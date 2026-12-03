# mon2sleep (보관됨, 2026-12-03)

2번 모니터를 자동으로 끄는 기능은 동작했지만, 끌 때와 켤 때마다 **1번 모니터까지 약 1초 꺼지고 커서가 1–2초 멈춰서** 쓰지 않기로 했다. 코드는 다시 시도할 때를 위해 남긴다.

## 보관 상태

| 항목 | 상태 |
| --- | --- |
| 코드 | 이 폴더 (`~/.local/share/scripts/display/archive/mon2sleep/`) |
| 서비스 | `mon2sleep.service` 사본만 여기 있음. `~/.config/systemd/user`에서 지우고 비활성화함 |
| 실행 파일 | `~/.local/bin/mon2sleep` 삭제 |
| 설정·상태 | `config.example.json`만 남김. `~/.config/mon2sleep`, `~/.local/state/mon2sleep`은 휴지통으로 보냄 |
| 다시 쓰기 | `go build -o ~/.local/bin/mon2sleep .`, 유닛을 `~/.config/systemd/user/`로 복사, `systemctl --user enable --now mon2sleep` |

## 측정과 확인 결과

| 항목 | 결과 |
| --- | --- |
| 절감 전력 | 콘센트 약 160W → 146–149W, 약 12–15W (2번 모니터를 쓰지 않는 동안만) |
| 커서 영역으로 켜기 | 1번 모니터 위쪽 20%로 커서를 올리면 정상적으로 켜짐 (사용자 확인) |
| 창 복원 | KWin 6이 창을 직접 되돌림. 닫힌 창 건너뛰기, 사용자가 옮긴 창 유지 분기도 KWin 스크립트로 직접 시험해 통과 |
| 배치 판정 | 위·아래·왼쪽·오른쪽, 어긋난 배치, 떨어진 배치 단위 테스트 통과 (`zone_test.go`) |

## 실패 내역

| # | 시도 | 결과 | 원인·근거 | 처리 |
| --- | --- | --- | --- | --- |
| 1 | 첫 실행 | 센서 스크립트 로딩 실패 | `load()`가 스크립트 파일을 쓴 뒤 `unload()`가 그 파일을 지움 | 순서를 바꿔 해결 |
| 2 | 자동으로 끈 뒤 PC 절전, 다음 날 아침 복귀 | 모니터는 꺼져 있는데 데몬은 켜진 줄 앎. `sleep` 명령 오류, 커서로 켜기도 안 됨 | 절전 복귀 때 KScreen이 잠깐 "켜짐"으로 보고함 → 데몬이 상태를 지움 → 이어서 KScreen이 저장된 "꺼짐" 설정을 다시 적용함 | 4초 뒤 다시 확인하기, 꺼진 모니터를 "꺼짐"으로 다시 인식하기를 넣어 해결. 직접 끈 경우로만 시험했고, 실제 절전 복귀로는 확인하지 못함 |
| 3 | 출력 끄기(`kscreen-doctor output.X.disable`) | **1번 모니터도 약 1초 꺼지고 커서가 1–2초 멈춤** (보관 사유) | 시험한 끄기·켜기 5번 모두 그 순간 1번 모니터(DP-3, connector 787)에 DRM `change` 이벤트가 찍힘. NVIDIA가 1번 모니터까지 다시 설정(modeset)하는 것으로 봄 | 해결 못 함 |
| 4 | DDC/CI 전원 명령 `VCP D6=4` (대기) | 모니터가 응답하지 않음 (`DDCRC_RETRIES`), 값은 그대로 On | JRY HDMI 모니터가 D6를 표시하지만 대기 값은 받지 않음 | 쓸 수 없음 |
| 5 | DDC/CI `VCP D6=5` (전원 끄기) | 모니터가 완전히 꺼지고 DDC 응답이 끊김. `D6=1`로 다시 켜지 못해 전원 버튼을 눌러야 했음 | 모니터가 DDC 회로까지 끔 | 쓸 수 없음. 다른 모니터에서도 D6=5는 시험하지 말 것 |
| 6 | KWin 레거시 KMS (`KWIN_DRM_NO_AMS=1`, environment.d) | 결과를 받지 못하고 사용자가 되돌림. 재부팅 중 LTS 커널로 부팅됨 | — | 미확인. 다시 시도한다면 첫 후보 |
| 7 | 모니터별 DPMS 끄기 | 시험 안 함 | KWin은 입력이 한 번만 들어와도 모든 화면을 다시 켠다고 판단 (소스 구조를 기억에 기대어 판단, 실측 아님) | 제외 |
| 8 | "화면 전체가 꺼질 때까지 미루기" 대안 | 철회 | KDE 화면 끄기가 이미 하는 일이라 스크립트가 할 일이 없음 (사용자 지적) | — |

## 다시 시도한다면

| 순서 | 방법 | 확인할 것 |
| --- | --- | --- |
| 1 | `KWIN_DRM_NO_AMS=1`로 로그인한 뒤 끄기·켜기 | DP-3 `change` 이벤트가 사라지는지, HDR·VRR·끊김 문제 |
| 2 | NVIDIA 드라이버 새 버전 | 같은 방식으로 DP-3 이벤트 확인 |
| 3 | 2번 모니터를 DDC 대기를 지원하는 모델로 교체 | `ddcutil getvcp d6` 후 `setvcp d6 4`, 이어서 `setvcp d6 1`로 다시 켜지는지 |
| 4 | 깜빡임은 받아들이고, 마우스가 N초 멈췄을 때만 끄기 | 켤 때의 깜빡임은 그대로 남음 |

DP-3 이벤트는 아래 명령으로 볼 수 있다 (powerdevil이 기록하는 udev 로그).

```bash
journalctl --user --since '-5min' | grep -E 'prop_connector'
```

---

## Original description

Turns the second monitor off when the cursor has not been on it for a while.
It turns the monitor back on when the cursor enters a strip of the neighbouring
monitor along the edge where the second monitor sits. KDE Plasma 6, Wayland.

- "Off" means the output is disabled (`kscreen-doctor output.X.disable`), so the
  monitor gets no signal and the GPU stops driving it. It is not DPMS blanking.
- Wake strip: the edge of the neighbour facing the target, `wake_zone` deep
  (0.2 = 20 % of its height for above/below, width for left/right), limited to
  the span the two monitors share. Works for top, bottom, left and right layouts.
- Windows: before turning off it records the windows on the target. When the
  monitor comes back, KWin 6 usually moves them back itself. mon2sleep then
  moves any that are still elsewhere. It skips windows that were closed, and
  windows you moved after they were evacuated.
- It does not turn off while any screen is blanked, while the target shows a
  fullscreen window (`keep_fullscreen`), or (opt-in) while an app inhibits screen
  power saving (`respect_inhibit`).
- On `off`, on service stop or on logout, it turns the monitor back on first.

## Use

```
mon2sleep status        # state, idle countdown, cursor region
mon2sleep on | off      # feature on/off (persisted); off also turns the monitor on
mon2sleep toggle        # for a shortcut
mon2sleep sleep | wake  # act now
mon2sleep reload        # after editing the config
```

Config: `~/.config/mon2sleep/config.json`. On first run it is created with
`target` set to the second-priority output.

| key | default | meaning |
| --- | --- | --- |
| `enabled` | true | automatic turn-off |
| `target` | auto | output name, e.g. `HDMI-A-1` |
| `idle_minutes` | 10 | minutes without the cursor on the target |
| `wake_zone` | 0.2 | wake strip depth (fraction of the neighbour) |
| `wake_dwell_ms` | 0 | cursor must stay in the strip this long |
| `keep_fullscreen` | true | never turn off over a fullscreen window |
| `respect_inhibit` | false | honour screen-power inhibitions (the dashboard holds one while an agent works, so off by default) |

State while off: `~/.local/state/mon2sleep/state.json`. If the daemon is
killed while the monitor is off, the next start keeps watching the wake strip.

## Build and install

```
go build -o ~/.local/bin/mon2sleep .
systemctl --user enable --now mon2sleep   # unit: ~/.config/systemd/user/mon2sleep.service
journalctl --user -u mon2sleep -f
```

## How it talks to KWin

KWin only lets scripts read the cursor and move windows. The daemon writes small
JS scripts to `$XDG_RUNTIME_DIR/mon2sleep/`. It loads them through
`org.kde.KWin /Scripting` and gets results on `local.mon2sleep` via `callDBus`.

- `mon2sleep-sensor`: a resident script. It reports only region changes (`target`, `wake`,
  `other`), not every mouse move, and is reloaded when the state flips.
- One-shot scripts: snapshot of the target's windows, their evacuated geometry,
  and the restore.
