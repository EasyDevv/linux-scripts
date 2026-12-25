#!/bin/bash

# YouTube 영상/재생목록(또는 yt-dlp가 아는 팟캐스트 URL) → meta.json + dialogue.txt
#   YouTube  ~/chat/scrape/youtube/<채널>/<YYMMDD>-<ID>/     팟캐스트  ~/chat/scrape/podcast/<시리즈>/<YYMMDD>-<ID>/
# 대사 출처 순서: 사람이 올린 원어 자막 → 로컬 GPU STT → (STT 실패 시에만) 원어 자동자막.
# 자동자막보다 STT가 정확해서 자동자막은 대조용으로만 쓴다. 번역 자막은 대사로 쓰지 않는다.
# URL을 모두 내려받은 뒤 모델을 한 번만 올려 한꺼번에 전사한다. 언어는 구간마다 자동 감지.
# STT 결과는 asr/finish.py가 검사하고, 이상하면 meta.json의 quality.ok=false + "경고:" 줄로 알린다.
# 채널 화자성향은 <채널>/channel.json에 solo|multi|unknown으로 유지, 이후 영상에 승계.

set -euo pipefail

BASE_DIR="${YT_BASE_DIR:-$HOME/chat/scrape}"
ASR_DIR="$(dirname "$(readlink -f "$0")")/asr"
# 모델 선정 근거·교체: evaluate-stt-models 스킬 (references/history.md)
STT_ARGS=()
STT_SOURCE="STT 전사 (CohereLabs/cohere-transcribe-2.0)"
FORCE_STT=0
PLAYLIST=0
ITEMS=""
SPEAKERS=""
USE_VPN=1
URLS=()

usage() {
	echo "사용법: $(basename "$0") [--playlist] [--items SPEC] [--speakers solo|multi] [--fast] [--stt] [--no-vpn] URL [URL...]"
	echo "  --playlist   재생목록 전체 처리 (기본: 단일 영상만)"
	echo "  --items SPEC yt-dlp --playlist-items 값 전달 (예: 1-10)"
	echo "  --speakers   채널 화자성향 지정 후 channel.json에 저장 (생략 시 기존값 승계)"
	echo "  --fast       대량용: cohere-transcribe-2.0-nano (기본보다 ~3배 빠름, 한·영 섞인 말에 약함)"
	echo "  --stt        사람이 올린 자막이 있어도 STT로 전사"
	echo "  --no-vpn     AdGuard VPN SOCKS 프록시 없이 직접 접속 (기본: VPN 경유, YT_PROXY로 주소 지정 가능)"
}

while [[ $# -gt 0 ]]; do
	case "$1" in
	--playlist)
		PLAYLIST=1
		shift
		;;
	--no-vpn)
		USE_VPN=0
		shift
		;;
	--fast)
		STT_ARGS=(--nano)
		STT_SOURCE="STT 전사 (CohereLabs/cohere-transcribe-2.0-nano)"
		shift
		;;
	--stt)
		FORCE_STT=1
		shift
		;;
	--items)
		ITEMS="$2"
		shift 2
		;;
	--speakers)
		[[ "$2" == "solo" || "$2" == "multi" ]] || {
			echo "오류: --speakers solo|multi"
			exit 1
		}
		SPEAKERS="$2"
		shift 2
		;;
	-h | --help)
		usage
		exit 0
		;;
	*)
		URLS+=("$1")
		shift
		;;
	esac
done

if [[ ${#URLS[@]} -eq 0 ]]; then
	usage
	exit 1
fi

for cmd in yt-dlp ffmpeg uv; do
	if ! command -v "$cmd" >/dev/null 2>&1; then
		echo "오류: '$cmd' 명령이 없습니다."
		exit 1
	fi
done

# yt-dlp 공통 옵션: YouTube 봇 차단("Sign in to confirm you're not a bot") 회피용 AdGuard VPN SOCKS
# 프록시와 JS 런타임(deno 없으면 bun). VPN이 끊겨 있으면 연결한다(SOCKS 모드라 시스템 라우팅 불변).
YTDLP_ARGS=()
VPN_AUTO=0
# 출구 IP가 봇 차단(또는 403)되면 이 순서로 위치를 바꿔 재시도 (adguardvpn-cli list-locations)
VPN_ROTATE=(Tokyo Seoul Singapore "Hong Kong" Taipei)
if [[ $USE_VPN -eq 1 ]]; then
	if [[ -z "${YT_PROXY:-}" ]]; then
		VPN_AUTO=1
		command -v adguardvpn-cli >/dev/null 2>&1 ||
			{
				echo "오류: adguardvpn-cli가 없습니다 (--no-vpn 또는 YT_PROXY 지정)."
				exit 1
			}
		if ! adguardvpn-cli status 2>/dev/null | grep -q 'SOCKS'; then
			adguardvpn-cli connect >/dev/null 2>&1 || true
		fi
		hostport=$(adguardvpn-cli status 2>/dev/null | sed 's/\x1b\[[0-9;]*m//g' |
			grep -oE 'listening on [0-9.]+:[0-9]+' | awk '{print $3}')
		[[ -n "$hostport" ]] || {
			echo "오류: AdGuard VPN SOCKS 연결 실패 (adguardvpn-cli config set-mode socks 확인)."
			exit 1
		}
		YT_PROXY="socks5://$hostport"
	fi
	YTDLP_ARGS+=(--proxy "$YT_PROXY")
fi
if ! command -v deno >/dev/null 2>&1 && command -v bun >/dev/null 2>&1; then
	YTDLP_ARGS+=(--js-runtimes bun)
fi
# 봇 차단/403 → 다음 VPN 위치로 재연결, 프록시 끊김(재연결 중) → 5초 뒤 연결 확인 후 같은 위치로 재시도.
ytdlp() {
	local err rc i=0 tries=0
	err=$(mktemp)
	while :; do
		rc=0
		yt-dlp "${YTDLP_ARGS[@]}" "$@" 2>"$err" || rc=$?
		if [[ $rc -eq 0 || $VPN_AUTO -eq 0 ]]; then break; fi
		if grep -qE 'not a bot|HTTP Error 403' "$err" && [[ $i -lt ${#VPN_ROTATE[@]} ]]; then
			echo "YouTube 차단 → VPN 위치 변경: ${VPN_ROTATE[$i]}" >&2
			adguardvpn-cli connect -l "${VPN_ROTATE[$i]}" </dev/null >/dev/null 2>&1 || true
			i=$((i + 1))
		elif grep -qiE 'connection refused|proxy' "$err" && [[ $tries -lt 3 ]]; then
			sleep 5
			tries=$((tries + 1))
			adguardvpn-cli status 2>/dev/null | grep -q 'SOCKS' ||
				adguardvpn-cli connect </dev/null >/dev/null 2>&1 || true
		else
			break
		fi
	done
	cat "$err" >&2
	rm -f "$err"
	return $rc
}

# 채널명 파일시스템 안전화
sanitize() {
	echo "$1" | tr '/:*?"<>|' '_' | sed 's/^ *//;s/ *$//'
}

# 채널 화자프로필 기록 (同 프로필이면 기존 speaker_names 유지)
write_channel_json() { # $1=파일 $2=채널명 $3=solo|multi|unknown
	python3 - "$1" "$2" "$3" <<'EOF'
import json, sys, datetime
cfile, cname, prof = sys.argv[1:4]
names, note = [], ""
try:
    old = json.load(open(cfile, encoding="utf-8"))
    if old.get("speakers") == prof:
        names = old.get("speaker_names", [])
        note = old.get("note", "")
except Exception:
    pass
with open(cfile, "w", encoding="utf-8") as f:
    json.dump({"channel": cname, "speakers": prof, "speaker_names": names,
               "updated": datetime.date.today().isoformat(), "note": note},
              f, ensure_ascii=False, indent=2)
    f.write("\n")
EOF
}

# SRT → 타임스탬프 없는 대사 (큐번호·타임라인·HTML태그·연속중복 제거)
srt_to_text() {
	sed -e 's/<[^>]*>//g' "$1" |
		grep -v -E '^[0-9]+$|^[0-9]{2}:[0-9]{2}:[0-9]{2},' |
		sed '/^$/d' | awk 'prev!=$0{print} {prev=$0}'
}

write_meta() { # $1=OUT $2=출처 $3=프로필 $4=channel.json $5=quality JSON(없으면 null). 제목 등은 $1/info.json에서.
	python3 - "$@" <<'EOF'
import json, os, sys
out, source, prof, cfile, quality = sys.argv[1:6]
info = json.load(open(f"{out}/info.json", encoding="utf-8"))
try:
    names = json.load(open(cfile, encoding="utf-8")).get("speaker_names", [])
except Exception:
    names = []
speakers = {"profile": prof, "count": 1 if prof == "solo" else None, "names": names, "attribution": "none"}
path = f"{out}/meta.json"
try:  # 다시 전사해도 사람이 적어 둔 화자 이름은 지우지 않는다
    speakers["names"] = json.load(open(path, encoding="utf-8"))["speakers"]["names"] or names
except Exception:
    pass
d = info.get("upload_date") or ""
meta = {"title": info.get("title"), "url": info.get("webpage_url"), "video_id": info["id"],
        "date": f"{d[:4]}-{d[4:6]}-{d[6:8]}", "duration_sec": info.get("duration"),
        "language": info.get("language"), "source": source, "speakers": speakers}
if quality != "null":
    meta["quality"] = json.loads(quality)
with open(path, "w", encoding="utf-8") as f:
    json.dump(meta, f, ensure_ascii=False, indent=2)
    f.write("\n")
os.remove(f"{out}/info.json")  # 만료되는 서명 URL이 들어 있어 남기지 않는다
EOF
}

# info.json → 줄마다: 추출기, 채널, 날짜, ID, 원어, 사람 자막 키, 자동자막 키 (없으면 빈 줄)
parse_info() {
	python3 - "$1" <<'EOF'
import json, sys
i = json.load(open(sys.argv[1], encoding="utf-8"))
if not i or not i.get("id"):
    sys.exit("영상 정보가 비어 있음")
manual = [k for k in (i.get("subtitles") or {}) if k != "live_chat"]
auto = i.get("automatic_captions") or {}
origs = [k for k in auto if k.endswith("-orig")]
lang = i.get("language") or (origs[0].removesuffix("-orig") if len(origs) == 1 else "")
base = lang.split("-")[0]
# 더빙 트랙이 있으면 *-orig가 여러 개다(ar-orig, en-orig …) → 영상 언어와 같은 것만
orig = next((k for k in origs if base and k.split("-")[0] == base), "")
same = [k for k in manual if base and k.split("-")[0] == base]
if not base and len(manual) == 1:
    same = manual
cap = orig or (lang if lang in auto else base if base in auto else "")
chan = i.get("channel") or i.get("series") or i.get("uploader") or "unknown"
for v in (i.get("extractor_key", ""), chan, i.get("upload_date") or "", i["id"], lang,
          (lang if lang in same else same[0]) if same else "", cap):
    print(" ".join(str(v).split()))
EOF
}

OK_LIST=()
FAIL_LIST=()
# STT 대기열 (같은 순번끼리 한 영상)
Q_OUT=()
Q_LANG=()
Q_CAP=()
Q_PROF=()
Q_CHAN=()
Q_NAME=()

# 1단계: 정보·자막·음성 내려받기. 사람 자막이 있으면 여기서 끝, 아니면 STT 대기열에 넣는다.
fetch_video() { # $1=URL
	local tmp f channel up_date vid lang manual cap kind
	tmp=$(mktemp)
	ytdlp --skip-download --no-playlist --quiet --no-warnings -J "$1" >"$tmp" || {
		rm -f "$tmp"
		return 1
	}
	sed -i -n '$p' "$tmp" # 재시도 전 실패한 시도가 찍은 "null" 줄을 버린다
	mapfile -t f < <(parse_info "$tmp")
	[[ ${#f[@]} -eq 7 && -n "${f[3]}" ]] || {
		rm -f "$tmp"
		return 1
	}
	channel="${f[1]}" up_date="${f[2]}" vid="${f[3]}" lang="${f[4]}" manual="${f[5]}" cap="${f[6]}"
	kind=podcast
	[[ "${f[0]}" == Youtube* ]] && kind=youtube

	local chan_dir
	chan_dir="$BASE_DIR/$kind/$(sanitize "$channel")"
	local out="$chan_dir/${up_date:2:6}-$vid" cj="$chan_dir/channel.json"
	mkdir -p "$out"
	mv "$tmp" "$out/info.json"
	# 채널 화자프로필: 플래그 > 기존 channel.json > 신규 unknown
	if [[ -n "$SPEAKERS" ]]; then
		write_channel_json "$cj" "$channel" "$SPEAKERS"
	elif [[ ! -f "$cj" ]]; then
		write_channel_json "$cj" "$channel" "unknown"
	fi
	local profile
	profile=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1])).get('speakers','unknown'))" "$cj")

	# 자막: 원어(사람/자동) + 한국어(번역 참고용). 이미 받은 info.json을 써서 YouTube 재조회를 줄인다.
	local k ref_ko=""
	[[ $kind == youtube ]] && ref_ko=ko
	for k in $(printf '%s\n' "$manual" "$cap" "$ref_ko" | awk 'NF && !s[$0]++'); do
		[[ -s "$out/$vid.$k.srt" ]] && continue
		ytdlp --load-info-json "$out/info.json" --skip-download --quiet --no-warnings \
			--write-subs --write-auto-subs --sub-langs "$k" --sub-format "srt/best" --convert-subs srt \
			-o "$out/%(id)s.%(ext)s" || echo "참고: 자막 $k 받기 실패 ($vid)" >&2
	done
	if [[ -n "$manual" && -s "$out/$vid.$manual.srt" && $FORCE_STT -eq 0 ]]; then
		srt_to_text "$out/$vid.$manual.srt" >"$out/dialogue.txt"
		write_meta "$out" "다운로드 자막 (사람 작성, youtube-subs-$manual)" "$profile" "$cj" null
		echo "자막완료: $out/meta.json"
		OK_LIST+=("$1")
		return 0
	fi

	# 음성: 원본 압축 그대로 받아 16kHz mono로 한 번만 변환 (중간 wav 수백 MB를 만들지 않음)
	if [[ ! -s "$out/vox.wav" ]]; then
		local audio
		# info.json의 주소는 발급받은 IP에 묶여 있다 → VPN 위치가 바뀌었으면 영상 URL로 새로 받는다
		yt-dlp "${YTDLP_ARGS[@]}" --load-info-json "$out/info.json" -f "ba/b" --quiet --no-warnings \
			-o "$out/audio.%(ext)s" 2>/dev/null ||
			ytdlp --no-playlist -f "ba/b" --quiet --no-warnings -o "$out/audio.%(ext)s" "$1" || return 1
		audio=$(find "$out" -maxdepth 1 -name 'audio.*' ! -name '*.part' | head -1)
		ffmpeg -nostdin -y -loglevel error -i "$audio" -vn -ar 16000 -ac 1 -f wav "$out/vox.wav.part" &&
			mv "$out/vox.wav.part" "$out/vox.wav" || return 1
	fi
	local capfile=""
	[[ -n "$cap" && -s "$out/$vid.$cap.srt" ]] && capfile="$out/$vid.$cap.srt"
	Q_OUT+=("$out")
	Q_LANG+=("$lang")
	Q_CAP+=("$capfile")
	Q_PROF+=("$profile")
	Q_CHAN+=("$cj")
	Q_NAME+=("$1")
}

# 2단계: 대기열 전체를 모델 한 번 로드로 전사 → 검사 → 저장.
transcribe_queue() {
	[[ ${#Q_OUT[@]} -gt 0 ]] || return 0
	local i out wavs=() rows log q rc=0
	for out in "${Q_OUT[@]}"; do wavs+=("$out/vox.wav"); done
	rows=$(mktemp)
	log=$(mktemp)
	uv run --quiet "$ASR_DIR/cohere2.py" "${STT_ARGS[@]}" "${wavs[@]}" </dev/null >"$rows" 2>"$log" || rc=$?
	if [[ $rc -ne 0 ]]; then
		echo "경고: STT 실행 실패"
		tail -5 "$log"
	fi
	for i in "${!Q_OUT[@]}"; do
		out="${Q_OUT[$i]}"
		cp "$log" "$out/stt.log"
		# 출력 순서 = 입력 순서
		if [[ $rc -eq 0 ]] && sed -n "$((i + 1))p" "$rows" >"$out/stt.jsonl" && [[ -s "$out/stt.jsonl" ]] &&
			q=$(uv run --quiet "$ASR_DIR/finish.py" "$out/stt.jsonl" "$out" "${Q_LANG[$i]}" ${Q_CAP[$i]:+"${Q_CAP[$i]}"}) &&
			[[ -s "$out/dialogue.txt" ]]; then
			write_meta "$out" "$STT_SOURCE" "${Q_PROF[$i]}" "${Q_CHAN[$i]}" "$q"
			echo "STT완료: $out/meta.json"
			python3 -c 'import json,sys
q=json.loads(sys.argv[1]); [print("경고: 전사 품질 의심 -", r) for r in q["reasons"]]' "$q"
			OK_LIST+=("${Q_NAME[$i]}")
		elif [[ -n "${Q_CAP[$i]}" ]]; then
			srt_to_text "${Q_CAP[$i]}" >"$out/dialogue.txt"
			write_meta "$out" "다운로드 자막 (자동 생성, STT 실패로 대체)" "${Q_PROF[$i]}" "${Q_CHAN[$i]}" null
			echo "경고: STT 실패 → 자동자막으로 대체: $out/meta.json"
			OK_LIST+=("${Q_NAME[$i]}")
		else
			FAIL_LIST+=("${Q_NAME[$i]}")
		fi
	done
	rm -f "$rows" "$log"
}

for url in "${URLS[@]}"; do
	if [[ $PLAYLIST -eq 1 ]]; then
		# 재생목록: 영상 ID 나열 후 개별 처리
		item_args=()
		[[ -n "$ITEMS" ]] && item_args=(--playlist-items "$ITEMS")
		ids=$(ytdlp --flat-playlist --quiet --no-warnings --print "%(id)s" \
			"${item_args[@]}" "$url") || {
			FAIL_LIST+=("$url (목록조회실패)")
			continue
		}
		while IFS= read -r vid; do
			[[ -z "$vid" ]] && continue
			fetch_video "https://www.youtube.com/watch?v=$vid" || FAIL_LIST+=("$vid")
		done <<<"$ids"
	else
		fetch_video "$url" || FAIL_LIST+=("$url")
	fi
done

transcribe_queue

echo ""
echo "--- 결과: 성공 ${#OK_LIST[@]} / 실패 ${#FAIL_LIST[@]} ---"
for f in "${FAIL_LIST[@]}"; do echo "실패: $f"; done
[[ ${#FAIL_LIST[@]} -gt 0 ]] && exit 1
exit 0
