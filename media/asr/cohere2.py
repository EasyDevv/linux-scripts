# /// script
# requires-python = ">=3.14,<3.15"
# dependencies = ["fast-gpu-asr==0.3.0", "torch>=2.14.1", "soundfile"]
# [[tool.uv.index]]
# name = "pytorch-cpu"
# url = "https://download.pytorch.org/whl/cpu"
# explicit = true
# [tool.uv.sources]
# torch = { index = "pytorch-cpu" }
# ///
"""Cohere Transcribe 2 (기본 2B, --nano 450M)를 TensorRT로 돌려 16kHz mono wav들을 전사. 파일마다 JSON 한 줄:
{file, text, sec, audio_sec, segments:[{start,end,text}], suspect:[구간 번호]}.

- 긴 파일을 그대로 받는다. 34초 이하로 조용한 지점에서 나누고, 모든 파일의 구간을 한 번에 배치 처리한다.
- --lang 생략 시 구간마다 언어를 자동 감지한다 (영어 음성을 한국어로 강제하던 사고 방지).
- 엔진은 GPU·TensorRT 버전 전용이라 첫 실행 때 ~/.cache/stt-engine 에 빌드한다 (이후 재사용).
- sec는 모델 로드를 뺀 전체 추론 시간을 오디오 길이로 배분한 값.
- suspect = 같은 말 반복(환각 루프) 구간. 반으로 다시 나눠 재전사해도 남은 것만 적는다.
"""

import argparse, json, re, shutil, subprocess, sys, time, zlib
from importlib.metadata import version
from pathlib import Path
import numpy as np
import soundfile as sf

MODEL = "CohereLabs/cohere-transcribe-2.0"
SR, MIN_SEC, MAX_SEC = 16000, 20.0, 34.0
REVISIONS = {
    "cohere-transcribe-2.0": "e7a14c47621a0b2f905fe22e42f601ac0e218201",
    "cohere-transcribe-2.0-nano": "d99838e261282b5198596c33d7a106ca66230ff0",
}


def engine_dir(name):
    gpu = subprocess.run(
        ["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"], capture_output=True, text=True, check=True
    ).stdout.splitlines()[0]
    key = f"{name}-{REVISIONS[name][:8]}-trt{version('tensorrt-cu13')}-{re.sub(r'[^A-Za-z0-9]+', '', gpu)}"
    out = Path.home() / ".cache/stt-engine" / key
    if not (out / "model_config.yaml").exists():
        print(f"엔진 빌드 (첫 실행만, 몇 분): {out}", file=sys.stderr, flush=True)
        tmp = out.with_name(out.name + ".tmp")
        shutil.rmtree(tmp, ignore_errors=True)
        subprocess.run(
            [
                str(Path(sys.executable).parent / "fast-gpu-asr-export-cohere"),
                "--model-id",
                f"{MODEL.split('/')[0]}/{name}",
                "--revision",
                REVISIONS[name],
                "--output-dir",
                str(tmp),
                "--batch-size",
                "32",
                "--decoder-batch-size",
                "256",
                "--precision",
                "bf16",
                "--optimization-level",
                "3",
            ],
            check=True,
            stdout=sys.stderr,
        )
        tmp.rename(out)
    return out


def split(a, lo_sec=MIN_SEC, hi_sec=MAX_SEC):
    """[lo,hi]초 안에서 가장 조용한 0.2초 창의 중앙에서 자른다 → [(시작, 끝)] 샘플."""
    hop, win = SR // 50, 10
    n = len(a) // hop
    e = np.concatenate([[0.0], np.cumsum((a[: n * hop].reshape(n, hop).astype(np.float64) ** 2).mean(1))])
    level = (e[win:] - e[:-win]) / win
    cuts, pos = [0], 0
    while len(a) - pos > hi_sec * SR:
        lo, hi = pos // hop + int(lo_sec * 50), pos // hop + int(hi_sec * 50) - win
        pos = (lo + int(np.argmin(level[lo:hi])) + win // 2) * hop
        cuts.append(pos)
    return list(zip(cuts, [*cuts[1:], len(a)]))


def looping(text):
    raw = text.encode()
    return len(raw) > 200 and len(raw) / len(zlib.compress(raw)) > 3.0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("wavs", nargs="+")
    # cohere2_nano.py(심볼릭 링크)로 부르면 nano: 평가 스킬이 러너를 파일 이름으로 고르기 때문
    ap.add_argument("--nano", action="store_true", default=Path(sys.argv[0]).stem.endswith("_nano"))
    ap.add_argument("--lang", default="auto")
    args = ap.parse_args()

    audio = []
    for f in args.wavs:
        a, sr = sf.read(f, dtype="float32")
        if sr != SR or a.ndim != 1:
            sys.exit(f"{f}: 16kHz mono wav가 아님")
        audio.append(a)

    engine = engine_dir(MODEL.split("/")[1] + ("-nano" if args.nano else ""))
    from fast_gpu_asr import CohereASR

    asr = CohereASR(engine)

    t0 = time.perf_counter()
    # 0.1초 미만은 엔진 최소 입력보다 짧다
    jobs = [(i, s, e) for i, a in enumerate(audio) for s, e in split(a) if e - s >= SR // 10]
    texts = asr([audio[i][s:e] for i, s, e in jobs], language=args.lang) if jobs else []
    suspect = set()
    for k in [k for k, t in enumerate(texts) if looping(t)]:
        i, s, e = jobs[k]
        clip = audio[i][s:e]
        retry = " ".join(asr([clip[x:y] for x, y in split(clip, 5.0, 12.0)], language=args.lang)).strip()
        if looping(retry):
            suspect.add(k)
        else:
            texts[k] = retry
    rate = (time.perf_counter() - t0) / max(sum(map(len, audio)), 1)

    for i, f in enumerate(args.wavs):
        mine = [k for k, j in enumerate(jobs) if j[0] == i]
        segs = [
            {"start": round(jobs[k][1] / SR, 2), "end": round(jobs[k][2] / SR, 2), "text": " ".join(texts[k].split())}
            for k in mine
        ]
        print(
            json.dumps(
                {
                    "file": f,
                    "text": " ".join(s["text"] for s in segs if s["text"]),
                    "sec": rate * len(audio[i]),
                    "audio_sec": len(audio[i]) / SR,
                    "segments": segs,
                    "suspect": [n for n, k in enumerate(mine) if k in suspect],
                },
                ensure_ascii=False,
            ),
            flush=True,
        )


if __name__ == "__main__":
    main()
