# /// script
# requires-python = ">=3.12"
# dependencies = ["rapidfuzz"]
# ///
"""STT 결과(JSONL 한 줄) → dialogue.txt + stt.srt + 품질 판정 JSON(stdout).

usage: uv run finish.py <stt.jsonl> <출력 폴더> <영상 언어|""> [자동자막.srt]

판정 {ok, reasons, caption_miss, caption_lang}:
- 글자 체계가 영상 언어와 다름 (영어 영상인데 한글이 섞임 = 모델이 번역·음차함)
- 같은 말 반복 구간이 남음
- 같은 언어의 자동자막에 있는 말의 10%(한·중·일 20%) 넘게가 전사에 없거나 다름
dialogue.txt는 시각이 없는 대사, stt.srt는 구간 시각 포함(인용 위치 찾기용).
"""

import json, re, sys
from pathlib import Path
from rapidfuzz.distance import Levenshtein

FOREIGN_MAX = 0.002
MISS_MAX, MISS_MAX_CJK = 0.10, 0.20  # 한국어 대화는 자동자막 자체가 부정확해 정상 전사도 11%까지 다름
HANGUL, KANA_HAN = r"[가-힣]", r"[\u3040-\u30ff\u4e00-\u9fff]"


def stamp(sec):
    ms = round(sec * 1000)
    return f"{ms // 3600000:02}:{ms // 60000 % 60:02}:{ms // 1000 % 60:02},{ms % 1000:03}"


def srt_text(path):
    out = []
    for line in Path(path).read_text(encoding="utf-8").splitlines():
        line = re.sub(r"<[^>]*>", "", line).strip()
        if line and "-->" not in line and not line.isdigit() and (not out or out[-1] != line):
            out.append(line)
    return " ".join(out)


def tokens(text, lang):
    text = re.sub(r"\[[^\]]*\]|\([^)]*\)|>>", " ", text.lower())
    if lang[:2] in ("ko", "ja", "zh"):  # 띄어쓰기 차이를 오류로 세지 않게 글자 단위
        return re.findall(r"\w", text)
    return re.findall(r"[\w']+", text)


def judge(text, lang, suspect=(), caption=None):
    reasons, miss, cap_lang = [], None, None
    letters = len(re.findall(r"[^\W\d_]", text)) or 1
    if not text.strip():
        reasons.append("전사 결과가 비어 있음")
    if lang and lang[:2] not in ("ko", "ja", "zh"):
        foreign = len(re.findall(f"{HANGUL}|{KANA_HAN}", text)) / letters
        if foreign > FOREIGN_MAX:
            reasons.append(f"영상 언어는 {lang}인데 한글·한자·가나가 {foreign:.1%}")
    elif lang[:2] == "ko" and len(re.findall(HANGUL, text)) / letters < 0.5:
        reasons.append("한국어 영상인데 한글이 절반 미만")
    if suspect:
        reasons.append(f"같은 말 반복 구간 {len(suspect)}개: {list(suspect)}")
    if caption:
        cap_lang = Path(caption).stem.split(".", 1)[-1]
        ref, hyp = tokens(srt_text(caption), cap_lang), tokens(text, cap_lang)
        if ref:
            ops = Levenshtein.editops(ref, hyp)
            miss = round(sum(o.tag != "insert" for o in ops) / len(ref), 4)
            if miss > (MISS_MAX_CJK if cap_lang[:2] in ("ko", "ja", "zh") else MISS_MAX):
                reasons.append(f"자동자막({cap_lang})과 {miss:.0%} 다름")
    return {"ok": not reasons, "reasons": reasons, "caption_miss": miss, "caption_lang": cap_lang}


if __name__ == "__main__":
    row = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    out, lang = Path(sys.argv[2]), sys.argv[3]
    segs = [s for s in row["segments"] if s["text"]]
    (out / "dialogue.txt").write_text("".join(s["text"] + "\n" for s in segs), encoding="utf-8")
    (out / "stt.srt").write_text(
        "".join(f"{n}\n{stamp(s['start'])} --> {stamp(s['end'])}\n{s['text']}\n\n" for n, s in enumerate(segs, 1)),
        encoding="utf-8",
    )
    q = judge(row["text"], lang, row["suspect"], sys.argv[4] if len(sys.argv) > 4 else None)
    print(
        json.dumps(
            {**q, "audio_sec": round(row["audio_sec"], 1), "infer_sec": round(row["sec"], 2)}, ensure_ascii=False
        )
    )
