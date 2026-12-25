# find_skill v8

Promotion rule holds. This report never promotes; `decision promote find_skill v8` is a separate step.

## Run

- generated: 2026-12-24T09:56:15.031Z
- cases: `/home/easydev/.local/share/scripts/dev/decision/evals/find_skill.jsonl` (88)
- backend: default · ladder openrouter/perplexity/pplx-decider-v1.3:free → openrouter/liquid/d1.3
- answered 88, unavailable 0, skipped 2, invalid 0
- backends used: openrouter/perplexity/pplx-decider-v1.3:free ×85

## Metrics

```text
metric                 v8
delegate            1.000
answered            1.000
exact               0.636
recall              0.979
precision           0.803
quiet               0.905
coverage            1.000
answered / cases    88/88
unavailable             0
p50 ms                754
p95 ms                896
cost USD          0.00000
calibrated            99%
```

## Promotion rule

```text
promotion rule (v8 floor): HOLDS
  floor recall ≥ 0.9: 0.979 ok
```

Rule: clears the feature floor, better on one metric, worse on none; p95 latency within 1.25×, cost within 1.1×, calibrated share within 0.05.

## Misses (v8, first 20)

| # | prompt | expected | got |
|---|---|---|---|
| 3 | SvelteKit 라우트에 툴바와 배지 추가하고 rune 상태로 바꿔줘 | {"skills":["build-frontend"],"rules":[]} | {"status":"routed","reason":"2 skills, 0 rules (asked 73 of 73)","skills":[{"name":"build-frontend","path":"/home/easydev/.agents/skills-routed/build/build-frontend/SKILL.md","description":"Builds and fixes Svelte SPA screens. Use when bui… |
| 4 | Add a retry button to the settings dialog in our Svelte app | {"skills":["build-frontend"],"rules":[]} | {"status":"routed","reason":"2 skills, 0 rules (asked 73 of 73)","skills":[{"name":"build-frontend","path":"/home/easydev/.agents/skills-routed/build/build-frontend/SKILL.md","description":"Builds and fixes Svelte SPA screens. Use when bui… |
| 5 | 당근에서 RTX 3090 시세 수집해줘 | {"skills":["browse-site"],"rules":[],"delegate":{"browse-site":"quick"}} | {"status":"routed","reason":"3 skills, 0 rules (asked 73 of 73)","skills":[{"name":"browse-site","path":"/home/easydev/.agents/skills-routed/web/browse-site/SKILL.md","description":"Site collection — 당근 daangn, 번개장터, 중고나라, 2CPU, 다나와, 디시, R… |
| 6 | CGV 용산 취소표 좌석 확인해줘 | {"skills":["browse-site"],"rules":[],"delegate":{"browse-site":"quick"}} | {"status":"routed","reason":"2 skills, 0 rules (asked 73 of 73)","skills":[{"name":"browse-site","path":"/home/easydev/.agents/skills-routed/web/browse-site/SKILL.md","description":"Site collection — 당근 daangn, 번개장터, 중고나라, 2CPU, 다나와, 디시, R… |
| 7 | Collect the top posts from this Reddit thread and summarize | {"skills":["browse-site"],"rules":[],"delegate":{"browse-site":"quick"}} | {"status":"routed","reason":"2 skills, 0 rules (asked 73 of 73)","skills":[{"name":"browse-site","path":"/home/easydev/.agents/skills-routed/web/browse-site/SKILL.md","description":"Site collection — 당근 daangn, 번개장터, 중고나라, 2CPU, 다나와, 디시, R… |
| 8 | 로그인이 필요한 페이지를 로그인 세션 저장해서 읽어와줘 | {"skills":["browser"],"rules":[],"delegate":{"browser":"quick"}} | {"status":"routed","reason":"2 skills, 0 rules (asked 73 of 73)","skills":[{"name":"browser","path":"/home/easydev/.agents/skills-routed/web/browser/SKILL.md","description":"Fetch, scrape, or render a web page with the `browser` CLI (headl… |
| 11 | 새 로그인 화면을 .product 에 Loop 로 먼저 만들어줘 | {"skills":["shape-product"],"rules":["design-themes","product-loop"]} | {"status":"routed","reason":"2 skills, 3 rules (asked 81 of 81)","skills":[{"name":"shape-product","path":"/home/easydev/dev/tools/stash/.agents/skills-routed/research/shape-product/SKILL.md","description":"Defines and edits `.product` Loo… |
| 12 | LOOP.md 에 새 surface 행 추가하고 page.svelte 초안 만들어 | {"skills":["shape-product"],"rules":["design-themes","product-loop"]} | {"status":"routed","reason":"2 skills, 3 rules (asked 81 of 81)","skills":[{"name":"shape-product","path":"/home/easydev/dev/tools/stash/.agents/skills-routed/research/shape-product/SKILL.md","description":"Defines and edits `.product` Loo… |
| 14 | 라이브 사이트 사이드바를 draft 에 똑같이 포팅하고 padding gap 다시 측정해줘 | {"skills":["shape-product"],"rules":["design-themes","product-loop"]} | {"status":"routed","reason":"3 skills, 3 rules (asked 81 of 81)","skills":[{"name":"shape-product","path":"/home/easydev/dev/tools/stash/.agents/skills-routed/research/shape-product/SKILL.md","description":"Defines and edits `.product` Loo… |
| 15 | 대시보드 화면들 캡처 떠서 라이트 다크 일관성 맞춰줘 | {"skills":["build-frontend"],"rules":[]} | {"status":"routed","reason":"3 skills, 0 rules (asked 73 of 73)","skills":[{"name":"build-frontend","path":"/home/easydev/.agents/skills-routed/build/build-frontend/SKILL.md","description":"Builds and fixes Svelte SPA screens. Use when bui… |
| 16 | 대시보드 UX 정리하고 중복 버튼 지워줘 | {"skills":["improve-ux"],"rules":[]} | {"status":"routed","reason":"3 skills, 0 rules (asked 73 of 73)","skills":[{"name":"improve-ux","path":"/home/easydev/.agents/skills-routed/build/improve-ux/SKILL.md","description":"UX cleanup of an existing frontend — dashboard simplifica… |
| 22 | 지난주 pi 세션 jsonl 분석해서 반복 실수 알려줘 | {"skills":["analyze-pi-sessions"],"rules":[]} | {"status":"routed","reason":"3 skills, 0 rules (asked 73 of 73)","skills":[{"name":"analyze-pi-sessions","path":"/home/easydev/.agents/skills-routed/agent-meta/analyze-pi-sessions/SKILL.md","description":"pi 세션 분석 — pi --session, pi sessio… |
| 23 | ratatui 로 두 패널 TUI 크레이트 만들어줘 | {"skills":["build-terminal"],"rules":[]} | {"status":"routed","reason":"nothing applies (asked 73 of 73)","skills":[],"rules":[],"candidates":73} |
| 26 | ASCII 와이어프레임으로 레이아웃 초안 그려줘 | {"skills":["write-ascii-draft"],"rules":[]} | {"status":"routed","reason":"2 skills, 4 rules (asked 92 of 92)","skills":[{"name":"write-ascii-draft","path":"/home/easydev/dev/dashboard/.agents/skills-routed/writing/write-ascii-draft/SKILL.md","description":"ASCII layout drafts (아스키, w… |
| 28 | 로컬 LLM 서버용 GPU 가격 대비 성능 비교해서 견적 짜줘 | {"skills":["evaluate-hardware-value"],"rules":[]} | {"status":"routed","reason":"3 skills, 0 rules (asked 73 of 73)","skills":[{"name":"evaluate-hardware-value","path":"/home/easydev/.agents/skills-routed/research/evaluate-hardware-value/SKILL.md","description":"Hardware price-performance f… |
| 29 | ComfyUI 결과 이미지를 1-5점으로 블라인드 평가하는 페이지 만들어줘 | {"skills":["evaluate-image-preference"],"rules":[]} | {"status":"routed","reason":"2 skills, 0 rules (asked 73 of 73)","skills":[{"name":"evaluate-image-preference","path":"/home/easydev/.agents/skills-routed/research/evaluate-image-preference/SKILL.md","description":"Rate generated images bl… |
| 38 | 고마워! | {"skills":[],"rules":[]} | {"status":"skipped","reason":"acknowledgement","skills":[],"rules":[],"candidates":0} |
| 40 | permission.bash 에 rm -rf 를 trash-put 으로 바꾸는 규칙을 넣어줘 | {"skills":[],"rules":["config-jsonc"]} | {"status":"routed","reason":"1 skills, 1 rules (asked 76 of 76)","skills":[{"name":"write-rule","path":"/home/easydev/.agents/skills-routed/agent-meta/write-rule/SKILL.md","description":"Writes or revises an agent rule file in ~/.agents/ru… |
| 41 | subagent 가 429를 받으면 같은 provider 형제 작업을 취소하도록 고쳐줘 | {"skills":[],"rules":["provider-errors"]} | {"status":"routed","reason":"0 skills, 2 rules (asked 76 of 76)","skills":[],"rules":[{"name":"provider-errors","path":"/home/easydev/.pi/agent/.agents/rules-routed/provider-errors.md","scope":"project","p":0.997,"body":"# Provider Errors\… |
| 47 | extensions/lib/usage-policy.ts 에서 402 응답도 quota-exhausted 로 분류되는지 확인하고 고쳐줘 | {"skills":[],"rules":["provider-errors"]} | {"status":"routed","reason":"1 skills, 2 rules (asked 74 of 76)","skills":[{"name":"write-pi-extension","path":"/home/easydev/.agents/skills-routed/agent-meta/write-pi-extension/SKILL.md","description":"Create and revise Pi TypeScript exte… |
