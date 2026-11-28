# executor 브라우저 통합 — chrome.service와 chrome.json을 executor 하나로

> 상태: P1–P4 구현·실환경 이전 완료(261128, 미커밋) · 대상: `dev/executor`, `~/.config/systemd/user/{executor,chrome}.*`, `dev/browser`

## Intent

### 확정 상태

Clarity 10/10 (261128, 사용자 확정)

### Problem

- 개발 서버(executor)와 CDP 브라우저(chrome)가 서비스 둘, 설정 파일 둘(`executor.json`, `chrome.json`)로 나뉘어 있다. 그런데 `chrome.json`에 남은 실질 정보는 창 크기뿐이다.
- bash `chrome` 감독자는 탭 URL 목록이 바뀔 때마다 Chrome을 재시작한다. 서비스를 재시작해도 창이 모두 닫혀서 작업이 끊긴다.
- 모든 탭이 9201 창 하나에 몰려 있다. dashboard를 다른 모니터에 따로 띄울 수 없고, 최대화 여부도 지정할 수 없다.

### Outcome

- `chrome.json`, `chrome.service`, `~/.local/usr/bin/chrome`이 없어지고 `executor.json`의 `$browser` 섹션이 브라우저 창을 정의한다.
- dashboard 탭은 CDP 9201 창에 열리고, 이 창은 priority 1 모니터에 뜬다. 나머지 탭은 CDP 9202 창에 열리고, 이 창은 priority 2 모니터에 뜬다.
- 창은 기본으로 최대화돼서 뜬다. 끄는 방법은 `$browser.maximize`(전역)와 창별 `maximize`(덮어쓰기) 두 가지다.
- executor를 재시작하거나 다시 빌드해도 Chrome 창은 살아 있다(PID 유지). 탭을 추가하거나 삭제해도 Chrome은 재시작되지 않는다.
- 9202 프로필은 기존 9201 프로필을 복사해서 로그인 세션을 이어 간다.

### Users and systems

- 사용자 본인(데스크톱 KDE Wayland, 모니터 DP-3 priority 1 / HDMI-A-1 priority 2)
- `dev/executor/src/{config,browser,supervisor,cli,lib}.rs`, `dev/executor/tests/browser.rs`
- `~/.config/systemd/user/executor.json`, `chrome.json`(삭제), `chrome.service`(삭제), `~/.local/usr/bin/chrome`(삭제)
- `~/.cache/browser/profiles/9201`, `9202`(복사본)
- `dev/browser/{fetch,close,list,main,chrome-instance}.ts`: 9202 예약, chrome.service 문구 정리

### Constraints

| 영역 | 제한 |
|---|---|
| 기동 | executor.service는 default.target 그대로 둔다. 브라우저 task만 `graphical-session.target` active를 기다리고, 기다리는 동안 dev 서버는 막지 않는다 |
| 프로세스 | Chrome은 포트별 transient unit `executor-browser-<port>.service`로 띄운다(`systemd-run --user`, `PartOf=graphical-session.target`). executor 종료는 Chrome을 멈추지 않는다. 멈춤은 `executor browser stop` |
| 재시작 | 유닛 재생성 조건은 실행 인자 spec 해시(Description에 저장)가 바뀔 때뿐이다. URL은 spec에 들어가지 않고 CDP `/json/new`, `/json/close`로 맞춘다 |
| 배치 | 모니터는 priority 번호로 지정한다. executor가 `kscreen-doctor -j`로 커넥터 이름을 구하고, 상주 KWin 스크립트가 `windowAdded` 시점(첫 프레임 전)에 출력 이동과 최대화를 적용한다. 최대화는 메인 창에만 적용한다. X11에서는 `windowRole == "browser"`인 창이고, role이 없는 Wayland에서는 그 class의 첫 창이다. 팝업은 최대화하지 않는다 |
| 호환 | 인스턴스 키 `browser: false`, `browser-cdp: "<port>"`를 계속 읽는다. 새 형식은 `browser: {"cdp": <port>}`. 이 키들은 env로 넘기지 않는다. `$`로 시작하는 최상위 키는 모두 예약 키로 본다 |
| 안전 | 프로필 복사는 9201 Chrome을 멈춘 뒤 `cp -a --reflink=auto`로 하고, 복사본의 `Singleton*`을 지운다. 삭제는 `trash-put`으로 한다 |
| 중단 | 테스트가 실패하거나 실환경 동작이 계획과 다르면 멈추고 보고한다 |

### Out of scope

- Wayland 네이티브 Chrome(`--ozone-platform=wayland`) 전환: 보류, 재논의
- 한 프로필 안에서 창 여러 개 배치(같은 class라 식별이 어렵다): 하지 않음
- `dev/browser`의 커밋 안 된 작업(`config.ts`/`open.ts` 배율 변경)은 건드리지 않음

### Verification

- `cd dev/executor && cargo test`: `$browser` 파싱, 예약 키 건너뛰기, `browser` 키의 env 제외, 창 배정(default/cdp/off), spec 해시가 URL 변경에 영향받지 않음
- 실환경: executor 재시작 뒤 KWin 덤프 스크립트로 `cdp-9201`이 DP-3에 최대화돼 있는지, `cdp-9202`가 HDMI-A-1에 최대화돼 있는지 확인
- 실환경: executor를 재시작한 뒤와 `executor.json`의 enabled를 토글한 뒤 Chrome 메인 PID가 그대로인지, 탭 목록(`/json/list`)이 바뀌는지 확인
- `cd dev/browser && bun test`

### Open questions

없음

## 1. 지금 있는 것 (261128 확인)

| 무엇 | 어디 | 쓸 수 있나 |
|---|---|---|
| bash 감독자: chrome.json + executor.json 병합, 포트별 Chrome, URL 바뀌면 재시작 | `~/.local/usr/bin/chrome` (`reconcile`, `port_specs`에 urls 포함) | 규칙만 이식 |
| executor 설정 파서: `$control` 말고는 모두 인스턴스로 읽고, 나머지 키는 env로 넘김 | `dev/executor/src/config.rs:427-438`, `:371-385` | 수정 |
| 감독 루프: notify watcher, fingerprint, 30초 안전 폴링 | `dev/executor/src/supervisor.rs:83-260` | 브라우저 task를 여기에 연결 |
| KWin 스크립트 D-Bus 로드 방식 | `dev/browser/kwin.ts:68-100` | 같은 호출을 gdbus로 사용 |
| 예약 포트 `[9201, 9222]` | `dev/browser/fetch.ts:27` | 9202 추가 |

## 2. 설정 형식

```jsonc
"$browser": {
  "maximize": true,
  "windows": {
    "9201": { "screen": 1 },
    "9202": { "screen": 2, "default": true }
  }
},
"dashboard": { "cmd": "...", "dir": "...", "browser": { "cdp": 9201 } }
```

창 필드: `screen`(priority, 생략하면 KWin 기본 배치), `maximize`(생략하면 전역 값), `width`/`height`(최대화가 꺼진 창, 기본 1440x900), `urls`(고정 탭), `default`(cdp를 지정하지 않은 인스턴스가 가는 창. 없으면 가장 작은 포트).

## 3. 단계

| 단계 | 범위 | 테스트 |
|---|---|---|
| P1 설정 | `config.rs`: 예약 키 건너뛰기, `browser` 파싱, `$browser` 파싱 | `cargo test` |
| P2 브라우저 task | `browser.rs`: 계획 계산, transient unit, KWin 스크립트, CDP 탭 동기화, `executor browser <list\|start\|stop\|restart\|log>` | `cargo test` + 실환경 |
| P3 이전 | chrome.service 중지·비활성화, 프로필 복사, executor 재시작, executor.json 갱신, 옛 파일 trash | 실환경 확인 3종 |
| P4 browser 도구 | 9202 예약, chrome.service 문구 정리 | `bun test` |

## 확인할 가정

| # | 가정 | 확인 방법 |
|---|---|---|
| A1 | 로그아웃하면 `PartOf=graphical-session.target`이 브라우저 유닛을 멈추고, 다음 로그인에서 executor가 다시 띄운다 | 로그아웃 후 재로그인하고 `executor browser list` |
| A2 | `windowAdded`에서 출력을 옮겨도 창이 다른 모니터에 먼저 보였다가 이동하는 일이 없다(Chrome은 Wayland 네이티브) | 육안 확인. 덤프 결과는 맞음(261128) |

확인됨(261128):
- systemd-run이 `PartOf`/`RestartSteps`를 받아들인다.
- Chrome 메인 프로세스가 `app-com.google.Chrome-<pid>.scope`로 옮겨 가도 `executor browser stop` 뒤에 남는 프로세스가 0개다.
- executor를 재시작해도 PID가 유지되고, 고정 탭을 추가하거나 삭제해도 PID가 유지된다.
- stop 뒤 35초 동안 다시 뜨지 않는다.
- 9201은 DP-3에서, 9202는 HDMI-A-1에서 최대화된다.

## 변경 이력

- 261128: 구현과 이전을 마쳤다. Chrome이 Wayland 네이티브라 `windowRole`이 비어 있어서, 최대화 대상 판정을 "class의 첫 창"으로 보강했다. 기존 `browser-cdp`/`browser` 키는 env에서 뺐다(`tests/config.rs` metadata_as_env 갱신).
- 261128: 처음 작성

## 참고

- `dev/executor/src/supervisor.rs`, `dev/executor/src/config.rs`, `dev/browser/kwin.ts`
