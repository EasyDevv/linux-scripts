# harness core — pi·agy 공통 클라이언트 코드를 한 곳으로

> 상태: 261219 구현 완료(커밋 없음), P1–P4 통과 · 잇는 기획: `~/.agents/docs/plan/261219-agy-port.md` · 대상: pi 확장, agy 플러그인, decision 계약

## Intent

- **확정 상태**: Clarity 9/10 (261219, 사용자 확정: B안, 위치 `~/.local/share/scripts/dev/harness`). 검증 방법은 제안값(아래 Verification).
- **Problem**
  - agy 플러그인이 pi 저장소 파일을 상대 경로 11곳으로 직접 import한다(`../../../../.pi/agent/extensions/...`). pi의 `bun run check`는 agy 테스트를 돌리지 않아, pi 쪽 변경이 agy를 조용히 깨뜨릴 수 있다.
  - 두 하네스가 함께 쓰는 순수 코드(스킬 선택 기록·포맷, 규칙 수집, 경로 확인, decision 응답 타입)의 주인이 pi다. 계약 주인은 decision이다.
  - lint 후속 문구, find_skill 결과 보고가 pi와 agy에 복사돼 있어 어긋날 수 있다.
  - agy 플러그인(코드)이 콘텐츠 저장소 `~/.agents`에 있어, lint 때마다 기준선 파일이 생겨 정리해야 한다.
- **Outcome**
  - `dev/harness/core/`에 공통 순수 코드와 그 테스트가 있다. pi 확장과 agy 플러그인은 둘 다 이것을 import하고, 서로의 파일은 import하지 않는다.
  - agy 플러그인은 `dev/harness/agy/`에 있고 `~/.gemini/config/plugins/agents-bridge`는 그쪽을 가리킨다.
  - lint 후속 문구는 `dev/lint/lint-files.ts` 한 곳에서 만든다.
  - pi·agy 동작은 바뀌지 않는다.
- **Users and systems**: pi 세션(`~/.pi/agent/extensions/decision/*`, `agents-rules.ts`, `easy-harness/session-capture.ts`, `lib/auto-lint.ts`), agy 세션(플러그인 전부, `~/.gemini/antigravity-cli/settings.json` statusLine), decision 문서(`CONTRACTS.md`, `AGENTS.md`), 규칙 `~/.agents/rules-routed/decision-harness-clients.md`, 계획 `~/.agents/docs/plan/261219-agy-port.md`.
- **Constraints**

  | 영역 | 한계 |
  |---|---|
  | 범위 | 순수 코드만 옮긴다. pi 전용(model_route, find_tool, `/decision` 대화상자, 패널)과 agy hooks 입출력은 제자리 |
  | 동작 | 로직 변경 없음. 옮기면서 생기는 차이는 import 경로뿐(예외: harness 이름을 인자로 받는 클라이언트 팩토리) |
  | 호환 | pi 쪽에 재수출용 빈 파일을 남기지 않는다. import를 직접 고친다 |
  | 의존 | core는 `node:*`만 쓴다. pi·agy SDK를 import하지 않는다 |
  | 중단 | 어느 저장소든 테스트·게이트가 새로 실패하면 그 단계에서 멈추고 보고 |
- **Out of scope**: pi 확장 전체 이동(C안, 보류, 재논의), decision 데몬 변경, `.agents` 콘텐츠, 커밋.
- **Verification**: `bun test` in `dev/harness/core`, `dev/harness/agy`, `dev/decision`; pi `bun run check`(작업 전과 같은 실패 수); `pi --no-session -p`로 find_skill 규칙 주입 1회, `agy -p`로 규칙 주입·guard 거부 1회.
- **Open questions**: 없음.

## 1. 지금 있는 것 (261219 확인)

| 코드 | 위치 | 쓰는 곳 |
|---|---|---|
| decision HTTP 클라이언트·응답 타입 | `~/.pi/agent/extensions/decision/client.ts` (226줄, `harness: "pi"` 고정) | pi 6파일; agy는 별도 `lib/client.ts`가 타입만 가져옴 |
| 스킬 선택 기록·포맷 | `decision/skills.ts` (573줄, `node:fs`/`node:path`만) | pi 2파일, agy 6곳 |
| 경로 존재 확인 | `decision/guard-path.ts` (19줄) | pi index, agy pre-tool |
| 규칙 파일 수집 | `lib/agent-rules.ts` (300줄) | pi 3파일, agy 2곳 |
| lint 후속 문구 | pi `lib/auto-lint.ts:102`, agy `hooks/stop.ts:18` (복사본) | 각자 |

## 2. 구조

```text
~/.local/share/scripts/dev/harness/
├─ core/            순수, node:* 만
│  ├─ decision-client.ts   decisionClient(harness) → requestFindSkill/Guard/Loop/Route/FindTool, reportOutcome, healthy
│  ├─ skills.ts            (pi decision/skills.ts 이동)
│  ├─ guard-path.ts        (이동)
│  ├─ agent-rules.ts       (pi lib/agent-rules.ts 이동)
│  └─ *.test.ts            (pi의 해당 테스트 이동)
├─ agy/             (~/.agents/agy-plugins/agents-bridge 이동)
└─ docs/plan/
pi  ~/.pi/agent/extensions/decision/client.ts → decisionClient("pi") 바인딩만
agy dev/harness/agy/lib/client.ts             → decisionClient("agy") 바인딩만
```

## 3. 단계

| 단계 | 범위 | 테스트 |
|---|---|---|
| P1 core | 파일 이동, `decisionClient(harness)`, lint 문구를 `lint-files.ts`로 | `bun test` in core, lint |
| P2 pi | import 수정, `client.ts`를 바인딩으로 | pi `bun run check` 실패 수 불변, `pi --no-session -p` |
| P3 agy | 플러그인 이동, import 수정, 링크·statusLine 재설치 | `bun test` in agy, `agy plugin list`, `agy -p` |
| P4 문서 | CONTRACTS/AGENTS, 규칙 경로, 이전 계획 | 문서 내 옛 경로 grep 0건 |

공통 완료 조건: 테스트 통과 → 라이브 1회 → 보고. 실패하면 그 단계에서 멈춘다.

## 확인할 가정

| # | 가정 | 확인 방법 |
|---|---|---|
| A1 | pi 확장이 저장소 밖 TS 모듈을 런타임에 로드한다 | `pi --no-session -p` 1회 후 decision 로그에 `harness:"pi"` find_skill |
| A2 | pi `check.ts`는 추적 파일만 보므로 core는 scripts 저장소 게이트가 맡는다 | `bun run check` 결과와 `dlint` in scripts |

## 변경 이력

- 261219 구현. core 44 tests, agy 57, decision 198 통과. pi `bun run check`: 새 lint 지적 0(옮긴 파일 4개 지적이 빠짐), 테스트 78→75(옮긴 3개는 core에서 통과), 기존 실패 1개 그대로. 라이브: `pi --no-session -p`와 agy TUI 모두 같은 규칙(`decision-harness-clients` 등)·guard 거부·routed 게이트·Stop lint 확인. A1·A2 확인됨.
- 261219 작성.

## 참고

- `~/.agents/docs/plan/261219-agy-port.md`
- `~/.local/share/scripts/dev/decision/CONTRACTS.md` › agy client
