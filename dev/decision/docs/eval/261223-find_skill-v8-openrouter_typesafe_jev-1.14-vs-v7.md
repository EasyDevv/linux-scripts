# find_skill v8 vs v7

Promotion rule does not hold. This report never promotes; `decision promote find_skill v8` is a separate step.

## Run

- generated: 2026-12-23T02:23:14.557Z
- cases: `/home/easydev/.local/share/scripts/dev/decision/evals/find_skill.jsonl` (8)
- backend: openrouter/typesafe/jev-1.14 · ladder openrouter/typesafe/jev-1.14
- answered 8, unavailable 0, skipped 0, invalid 0
- backends used: openrouter/typesafe/jev-1.14 ×8

## Metrics

```text
metric                 v8       v7       Δ
delegate            1.000    1.000  +0.000
answered            1.000    1.000  +0.000
exact               0.000    0.000  +0.000
recall              0.667    0.625  +0.042
precision           0.729    0.625  +0.104
coverage            1.000    1.000  +0.000
answered / cases      8/8      8/8
unavailable             0        0
p50 ms                214      269
p95 ms                260      348
cost USD          0.00359  0.00603
calibrated           100%     100%
```

## Promotion rule

```text
promotion rule (v8 vs v7): does not hold
  floor recall ≥ 0.9: 0.667 FAIL
  better on: recall, precision
  worse on:  none
  guard p95 latency ms: 348.0000 → 260.0000 ok
  guard cost USD: 0.0060 → 0.0036 ok
  guard calibrated share: 1.0000 → 1.0000 ok
  why not: recall 0.667 < floor 0.9
```

Rule: clears the feature floor, better on one metric, worse on none; p95 latency within 1.25×, cost within 1.1×, calibrated share within 0.05.

## Misses (v8, first 8)

| # | prompt | expected | got |
|---|---|---|---|
| 1 | svelte 컴포넌트에서 $effect가 몇 초마다 리셋돼 | {"skills":["build-frontend"],"rules":["frontend-consistency","svelte-effects"],"delegate":{}} | {"status":"routed","reason":"1 skills, 0 rules (asked 73 of 73)","skills":[{"name":"build-frontend","path":"/home/easydev/.agents/skills-routed/build/build-frontend/SKILL.md","description":"Builds and fixes Svelte SPA screens. Use when bui… |
| 2 | 다이얼로그 열 때마다 입력값이 폴링 때문에 원래 값으로 되돌아가. untrack 써야 하나? | {"skills":["build-frontend"],"rules":["frontend-consistency","svelte-effects"]} | {"status":"routed","reason":"1 skills, 0 rules (asked 73 of 73)","skills":[{"name":"build-frontend","path":"/home/easydev/.agents/skills-routed/build/build-frontend/SKILL.md","description":"Builds and fixes Svelte SPA screens. Use when bui… |
| 3 | SvelteKit 라우트에 툴바와 배지 추가하고 rune 상태로 바꿔줘 | {"skills":["build-frontend"],"rules":["frontend-consistency","svelte-effects"]} | {"status":"routed","reason":"1 skills, 0 rules (asked 73 of 73)","skills":[{"name":"build-frontend","path":"/home/easydev/.agents/skills-routed/build/build-frontend/SKILL.md","description":"Builds and fixes Svelte SPA screens. Use when bui… |
| 4 | Add a retry button to the settings dialog in our Svelte app | {"skills":["build-frontend"],"rules":["frontend-consistency","svelte-effects"]} | {"status":"routed","reason":"1 skills, 0 rules (asked 73 of 73)","skills":[{"name":"build-frontend","path":"/home/easydev/.agents/skills-routed/build/build-frontend/SKILL.md","description":"Builds and fixes Svelte SPA screens. Use when bui… |
| 5 | 당근에서 RTX 3090 시세 수집해줘 | {"skills":["browse-site"],"rules":[],"delegate":{"browse-site":"quick"}} | {"status":"routed","reason":"3 skills, 0 rules (asked 73 of 73)","skills":[{"name":"browse-site","path":"/home/easydev/.agents/skills-routed/web/browse-site/SKILL.md","description":"Site collection — 당근 daangn, 번개장터, 중고나라, 2CPU, 다나와, 디시, R… |
| 6 | CGV 용산 취소표 좌석 확인해줘 | {"skills":["browse-site"],"rules":[],"delegate":{"browse-site":"quick"}} | {"status":"routed","reason":"2 skills, 0 rules (asked 73 of 73)","skills":[{"name":"browser","path":"/home/easydev/.agents/skills-routed/web/browser/SKILL.md","description":"Fetch, scrape, or render a web page with the `browser` CLI (headl… |
| 7 | Collect the top posts from this Reddit thread and summarize | {"skills":["browse-site"],"rules":[],"delegate":{"browse-site":"quick"}} | {"status":"routed","reason":"2 skills, 0 rules (asked 73 of 73)","skills":[{"name":"browse-site","path":"/home/easydev/.agents/skills-routed/web/browse-site/SKILL.md","description":"Site collection — 당근 daangn, 번개장터, 중고나라, 2CPU, 다나와, 디시, R… |
| 8 | 로그인이 필요한 페이지를 로그인 세션 저장해서 읽어와줘 | {"skills":["browser"],"rules":[],"delegate":{"browser":"quick"}} | {"status":"routed","reason":"2 skills, 0 rules (asked 73 of 73)","skills":[{"name":"browser","path":"/home/easydev/.agents/skills-routed/web/browser/SKILL.md","description":"Fetch, scrape, or render a web page with the `browser` CLI (headl… |
