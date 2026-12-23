# find_skill v8 vs v7

Promotion rule holds. This report never promotes; `decision promote find_skill v8` is a separate step.

## Run

- generated: 2026-12-23T02:45:16.401Z
- cases: `evals/synthetic/find_skill.all.jsonl` (40)
- backend: default · ladder openrouter/perplexity/pplx-decider-v1.3:free → openrouter/liquid/d1.3
- answered 40, unavailable 0, skipped 0, invalid 0
- backends used: openrouter/perplexity/pplx-decider-v1.3:free ×40

## Metrics

```text
metric                 v8       v7       Δ
answered            1.000    1.000  +0.000
exact               0.575    0.475  +0.100
recall              0.988    0.988  +0.000
precision           0.773    0.694  +0.079
quiet               0.875    0.750  +0.125
coverage            1.000    1.000  +0.000
answered / cases    40/40    40/40
unavailable             0        0
p50 ms                726      871
p95 ms                775     1035
cost USD          0.00000  0.00000
calibrated           100%     100%
```

## Promotion rule

```text
promotion rule (v8 vs v7): HOLDS
  floor recall ≥ 0.9: 0.988 ok
  better on: exact, precision, quiet
  worse on:  none
  guard p95 latency ms: 1035.0000 → 775.0000 ok
  guard cost USD: 0.0000 → 0.0000 ok
  guard calibrated share: 1.0000 → 1.0000 ok
```

Rule: clears the feature floor, better on one metric, worse on none; p95 latency within 1.25×, cost within 1.1×, calibrated share within 0.05.

## Misses (v8, first 17)

| # | prompt | expected | got |
|---|---|---|---|
| 2 | I moved our settings dialog into its own component and now the build fails with "Cannot find module '$lib/components/ui/select'". The repo uses shadcn-svelte; fix the imports and the component wiring. | {"skills":["shadcn-svelte"],"rules":[]} | {"status":"routed","reason":"2 skills, 0 rules (asked 73 of 73)","skills":[{"name":"shadcn-svelte","path":"/home/easydev/.agents/skills-routed/build/shadcn-svelte/SKILL.md","description":"Fix or edit Svelte/SvelteKit UI built with shadcn-s… |
| 3 | 예약 화면이랑 설정 화면을 나란히 열어보면 버튼 높이랑 아이콘 정렬이 서로 달라 보여. 두 화면 캡처를 라이트/다크로 비교해서 맞춰줘. | {"skills":["build-frontend"],"rules":[]} | {"status":"routed","reason":"2 skills, 0 rules (asked 73 of 73)","skills":[{"name":"build-frontend","path":"/home/easydev/.agents/skills-routed/build/build-frontend/SKILL.md","description":"Builds and fixes Svelte SPA screens. Use when bui… |
| 4 | 고객용 관리자 페이지에 같은 저장 버튼이 헤더랑 카드 안에 두 개 있어. 중복 컨트롤 정리하고, 바뀐 화면은 캡처로 다시 확인해줘. | {"skills":["improve-ux"],"rules":[]} | {"status":"routed","reason":"3 skills, 0 rules (asked 73 of 73)","skills":[{"name":"improve-ux","path":"/home/easydev/.agents/skills-routed/build/improve-ux/SKILL.md","description":"UX cleanup of an existing frontend — dashboard simplifica… |
| 5 | 이 에러 좀 봐줘. 결제 수단 다이얼로그에서 저장 누르면 나오고, 화면은 그대로 멈춰 있어. TypeError: Cannot read properties of null (reading 'focus') at SelectContent.svelte:84:12 at tick (svelte/src/internal/client/runtime.js:512:9) 원인 찾아서 고쳐줘. | {"skills":["bun-webview","shadcn-svelte"],"rules":[]} | {"status":"routed","reason":"3 skills, 0 rules (asked 73 of 73)","skills":[{"name":"build-frontend","path":"/home/easydev/.agents/skills-routed/build/build-frontend/SKILL.md","description":"Builds and fixes Svelte SPA screens. Use when bui… |
| 8 | 매일 밤 청구서 PDF를 내려받는 걸 자동화하고 싶어. 일회성 클릭이 아니라 CI에서 다시 돌릴 수 있는 Bun 스크립트로 만들어줘. 로그인 세션은 이미 9222에 있어. | {"skills":["web-automation"],"rules":[]} | {"status":"routed","reason":"2 skills, 0 rules (asked 73 of 73)","skills":[{"name":"browser","path":"/home/easydev/.agents/skills-routed/web/browser/SKILL.md","description":"Fetch, scrape, or render a web page with the `browser` CLI (headl… |
| 9 | 지금 크롬 9222에 프로젝트 생성 모달이 떠 있어. '만들기'를 눌렀을 때 모달이 안 닫히는 것 같은데, 그 탭에서 직접 눌러보고 콘솔이랑 상태를 확인해줘. | {"skills":["bun-webview"],"rules":[]} | {"status":"routed","reason":"2 skills, 0 rules (asked 73 of 73)","skills":[{"name":"bun-webview","path":"/home/easydev/.agents/skills-routed/web/bun-webview/SKILL.md","description":"Reproduces a live UI bug in Chrome through CDP by driving… |
| 11 | 디시 컴퓨터 갤에서 RTX 4090 언급된 글 제목이랑 본문에 적힌 가격만 최근 30개 수집해줘. 댓글은 필요 없어. | {"skills":["browse-site"],"rules":[]} | {"status":"routed","reason":"2 skills, 0 rules (asked 73 of 73)","skills":[{"name":"browse-site","path":"/home/easydev/.agents/skills-routed/web/browse-site/SKILL.md","description":"Site collection — 당근 daangn, 번개장터, 중고나라, 2CPU, 다나와, 디시, R… |
| 13 | 이번 주 pi 세션들 중에서 tool 에러가 같은 방식으로 반복된 것만 골라 원인 정리해줘. 세션 전체 스캔은 하지 말고 7일로 제한해. | {"skills":["analyze-pi-sessions"],"rules":[]} | {"status":"routed","reason":"3 skills, 0 rules (asked 73 of 73)","skills":[{"name":"analyze-pi-sessions","path":"/home/easydev/.agents/skills-routed/agent-meta/analyze-pi-sessions/SKILL.md","description":"pi 세션 분석 — pi --session, pi sessio… |
| 20 | 대시보드 홈이랑 프로젝트 목록부터. 둘 다 1440이랑 390으로 라이트/다크 캡처해줘. | {"skills":["build-frontend"],"rules":[]} | {"status":"routed","reason":"3 skills, 0 rules (asked 73 of 73)","skills":[{"name":"improve-ux","path":"/home/easydev/.agents/skills-routed/build/improve-ux/SKILL.md","description":"UX cleanup of an existing frontend — dashboard simplifica… |
| 25 | apps/server에 upload 라우트를 새로 넣고 서비스를 재시작했는데 웹에서는 계속 400이야. 응답은 {"error":"Unknown operation."}이고, 페이지는 정상으로 보여. 서버 쪽 라우트 등록이랑 실제 응답을 확인해줘. | {"skills":["build-backend","bun-webview"],"rules":[]} | {"status":"routed","reason":"1 skills, 0 rules (asked 73 of 73)","skills":[{"name":"build-backend","path":"/home/easydev/.agents/skills-routed/build/build-backend/SKILL.md","description":"HTTP API + auth — Actix/Rust handlers, login/sessio… |
| 26 | 4090 두 장이랑 3090 네 장 중에 로컬 LLM에서 tok/s당 가격이 어느 쪽이 나은지 중고 시세로 계산해줘. 2CPU랑 당근 가격을 같이 보고, 추정치는 표시해줘. | {"skills":["evaluate-hardware-value","browse-site"],"rules":[]} | {"status":"routed","reason":"3 skills, 0 rules (asked 73 of 73)","skills":[{"name":"evaluate-hardware-value","path":"/home/easydev/.agents/skills-routed/research/evaluate-hardware-value/SKILL.md","description":"Hardware price-performance f… |
| 27 | ~/.claude/projects/-home-easydev-dev-dashboard 아래 세션 5017da19-4f2a-4c1e-9a3b-2c7d8e9f0011에서 같은 권한 에러가 반복됐어. 그 세션만 근거로 원인과 재발 방지책 정리해줘. | {"skills":["analyze-claude-sessions"],"rules":[]} | {"status":"routed","reason":"3 skills, 0 rules (asked 73 of 73)","skills":[{"name":"analyze-claude-sessions","path":"/home/easydev/.agents/skills-routed/agent-meta/analyze-claude-sessions/SKILL.md","description":"Claude Code 세션 분석 — sessio… |
| 28 | 최근 7일 decision 로그에서 find_skill이 frontend-consistency를 계속 놓쳤어. Find the prompts where it missed and fix the rule description or path glob. | {"skills":["improve-decision-workflow"],"rules":[]} | {"status":"routed","reason":"3 skills, 1 rules (asked 73 of 73)","skills":[{"name":"improve-decision-workflow","path":"/home/easydev/.agents/skills-routed/agent-meta/improve-decision-workflow/SKILL.md","description":"decision daemon misses… |
| 31 | ~/.local/share/scripts/dev/db-sync에 스냅샷 고르는 화살표 메뉴를 넣고, --help를 카테고리별로 묶어줘. 넘버 메뉴는 없애고. | {"skills":["build-terminal"],"rules":[]} | {"status":"routed","reason":"2 skills, 0 rules (asked 73 of 73)","skills":[{"name":"build-terminal","path":"/home/easydev/.agents/skills-routed/build/build-terminal/SKILL.md","description":"Builds a Go Bubble Tea v2 terminal tool: alt-scre… |
| 35 | 카드 그리드로. 빈 상태 문구도 같이 넣어줘. | {"skills":["build-frontend"],"rules":[]} | {"status":"routed","reason":"2 skills, 0 rules (asked 73 of 73)","skills":[{"name":"build-frontend","path":"/home/easydev/.agents/skills-routed/build/build-frontend/SKILL.md","description":"Builds and fixes Svelte SPA screens. Use when bui… |
| 36 | 응, 그리드 켜고 같은 시드끼리 나란히 보이게 해줘. 점수는 1-5 그대로. | {"skills":["evaluate-image-preference"],"rules":[]} | {"status":"routed","reason":"2 skills, 0 rules (asked 73 of 73)","skills":[{"name":"evaluate-image-preference","path":"/home/easydev/.agents/skills-routed/research/evaluate-image-preference/SKILL.md","description":"Rate generated images bl… |
| 37 | Playwright랑 Puppeteer 중에 새 프로젝트 기준으로 뭐가 더 나아? 우리 코드는 아직 안 건드려. | {"skills":[],"rules":[]} | {"status":"routed","reason":"1 skills, 0 rules (asked 73 of 73)","skills":[{"name":"deep-research","path":"/home/easydev/.agents/skills-routed/research/deep-research/SKILL.md","description":"Multi-angle web research — parallel subagents se… |
