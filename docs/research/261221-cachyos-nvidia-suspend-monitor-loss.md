# CachyOS 절전 복귀 후 모니터 미인식 원인 분석

## 요약

최근 발생한 두 차례의 절전-복귀 모니터 미인식 및 강제 재부팅은 **`nvidia-open 620.85.02`와 `linux-cachyos 7.3.x` 조합의 S3 VRAM 보존·복원 및 `nvidia-drm` 아토믹 플립 회귀**가 1차 원인이며, 부팅 `-2`의 NVKMS GEM 메모리 할당 실패 폭주(57,829건)와 부팅 `-1`의 DPMS `Flip event timeout`/`nv_flip == NULL` 및 KWin `EGL_BAD_CONTEXT` 종료 로그가 이를 직접 입증합니다. 여기에 12월 5일 S3 하드 행을 우회하려고 적용한 `options nvidia_drm fbdev=0`과 CachyOS의 `nvidia-suspend/resume.service` 비활성 기본값이 겹치면서 복귀 시 VT 전환·커넥터 재프로브·fbcon 안전망이 모두 사라져, KWin 종료 직후 모니터 신호가 영구 상실된 것으로 분석됩니다.

---

## 1. 로컬 시스템 환경 및 2건 장애 로그 포렌식

대상 시스템은 **CachyOS x86_64**, 커널 `linux-cachyos 7.3.9-1`, `linux-cachyos-nvidia-open 7.3.9-1` / `nvidia-utils 620.85.02-1`, `kwin 6.8.4-2.1` (Wayland), `plasma-workspace 6.8.4-1.1`, `systemd 262.2-1` 조합이며 GPU는 **NVIDIA GeForce RTX 3090 (GA102, PCI `0000:0a:00.0`)**, 출력은 **듀얼 4K (`DP-3` Samsung `3840x2160@60`, `HDMI-A-1` JRY `3840x2160@60`)**입니다.

패키지 이력(`/var/log/pacman.log`)상 `nvidia-utils`는 2026-12-04 `620.73.04 -> 620.85.02`로 업그레이드된 뒤 같은 날 롤백되었고, **2026-12-08 `620.85.02` + `linux-cachyos 7.3.8-1` + `kwin 6.8.4-1.1`**로 재업그레이드되었으며 **2026-12-17 `linux-cachyos 7.3.9-1` + `kwin 6.8.4-2.1`**로 갱신되었습니다.

### 장애 1: 부팅 `-2` (`2026-12-21 09:47:22 ~ 09:47:50 KST`)

- `journalctl -b -2` 전체(28초, 57,829줄)가 단 하나의 커널 에러로 초당 약 2,065회 폭주한 뒤 비정상 강제 전원 차단(dirty journal)으로 종료되었습니다.

```text
12월 21 09:47:22 cachyos-x8664 kernel: [drm:nv_drm_gem_alloc_nvkms_memory_ioctl [nvidia_drm]] *ERROR* [nvidia-drm] [GPU ID 0x00000a00] Failed to allocate NVKMS memory for GEM object
```

- `cachyos-settings 1:1.4.9-1`이 배포하는 `/usr/lib/systemd/journald.conf.d/00-journal-size.conf`의 `SystemMaxUse=50M` 제한 때문에 이 에러 폭주가 부팅 `-2` 초반과 그 이전 부팅 로그를 모두 로테이션했습니다.

### 장애 2: 부팅 `-1` (`2026-12-21 09:48:18 ~ 13:15:51 KST`)

- 부팅 `-1`은 3시간 이상 정상 동작한 뒤, 유휴 자동 절전 1회에서 다음 타임라인으로 붕괴했습니다.

| 시각 (KST) | 이벤트 및 핵심 로그 | 의미 |
|---|---|---|
| `12:50:02` | `kscreenlocker_greet` 시작 (`TurnOffDisplayIdleTimeoutSec=600`, `Timeout=10`) | 유휴 10분 도달, 화면 잠금 및 DPMS 끄기 |
| `12:51:06`–`09` | `[nvidia-drm] Flip event timeout on head 0` → `head 1` → `WARNING: nvidia-drm/nvidia-drm-crtc.h:371 at __nv_drm_handle_flip_event` (`nv_flip == NULL`) | **절전 19분 전** DPMS 꺼짐 단계에서 이미 `nvidia-drm` 아토믹 플립 타임아웃 발생 |
| `13:10:02`–`04` | `org_kde_powerde` 자동 절전 요청(`AutoSuspendIdleTimeoutSec=1800`) → `PM: suspend entry (deep)` → 앱 20여 개 `There are no outputs - creating placeholder screen` → `NVRM: knvlinkCoreShutdownDeviceLinks_IMPL` | S3 `deep` 절전 진입 (`nvidia-suspend.service` 미실행, 커널 notifier 사용) |
| `13:15:18`–`20` | `pcieport 0000:00:03.1` / `nvidia 0000:0a:00.0` `pci_pm_resume returned 0` → `PM: suspend exit` → `enp9s0`·USB 키보드 정상 복구 | 커널·PCIe·네트워크·USB S3 복귀는 Xid/PCIe AER 에러 없이 정상 완료 |
| `13:15:39`–`40` | `kwin_wayland`: `A graphics reset attributable to the current GL context occurred.` → `EglGbmLayerSurface::renderTestBuffer: failed to make opengl context current` (50회) → `Create Context failed "EGL_BAD_CONTEXT"` → **`We are going to quit KWin now as it is broken`** | 복귀 후 화면 출력 복원 시 GL/EGL 컨텍스트 붕괴로 KWin 자진 종료 |
| `13:15:48`–`51` | `Flip event timeout on head 0` → `head 1` → `WARNING: nv_flip == NULL` 출력 중 로그 중단 (dirty journal) | KWin 종료 직후 fbcon도 없어 화면 완전 무신호 → 강제 전원 차단 |

### 로컬 커스텀 설정 상태

- `/etc/modprobe.d/90-nvidia-no-fbdev.conf` (2026-12-05 작성): `options nvidia_drm fbdev=0` (주석: `S3 resume hung in nv_pm_notifier -> drm_fb_helper_set_suspend -> fbcon redraw -> modeset -> GSP RPC poll`). 현재 `/sys/class/graphics/fb0`가 존재하지 않으며 `/dev/dri`에는 `card0`(`nvidia`) 단일 노드만 존재합니다.
- `/etc/systemd/sleep.conf.d/10-deep-only.conf` (2026-12-04 작성): `SuspendState=mem` (`/sys/power/mem_sleep` = `s2idle [deep]`).
- 커널 파라미터(`/etc/default/limine`): `pcie_aspm.policy=powersupersave gpu_unlock.targets=all`.
- 드라이버 활성 파라미터(`/proc/driver/nvidia/params`): `PreserveVideoMemoryAllocations=2`, `UseKernelSuspendNotifiers=1`, `DynamicPowerManagement=3`, `EnableS0ixPowerManagement=0`, `TemporaryFilePath=""`. `nvidia-{suspend,resume,hibernate,suspend-then-hibernate}.service`는 모두 `disabled`입니다.
- 메모리/스토리지: RAM 62 GiB, zram 스왑 62.7 GiB, `/tmp` 32 GiB tmpfs, `/var/tmp` NVMe 476 GiB 여유.

---

## 2. CachyOS 이슈 및 기본 설정 변화

### 커널 7.3.x + `nvidia-open 620.x` 절전·복귀 이슈

- CachyOS 기본 환경(Ampere RTX 3080 + `linux-cachyos 7.3.5` + `nvidia-open 620.73.04` + KDE Wayland + S3 `deep`)에서 첫 절전 복귀 시 `Flip event timeout on head 0`과 함께 디스플레이 출력이 깨지며 재부팅 전까지 복구되지 않는 이슈가 보고되어 미해결 상태입니다 [CachyOS-PKGBUILDS#2176](https://github.com/CachyOS/CachyOS-PKGBUILDS/issues/2176).
- 해당 리포터는 `nvidia-{suspend,resume,hibernate}.service` 재활성화와 `NVreg_PreserveVideoMemoryAllocations=1 NVreg_TemporaryFilePath=/var/tmp` 명시로 문제를 해결했으며, CachyOS 측 기여자는 595+ 기본 커널 notifier 경로에서 `NVreg_TemporaryFilePath=/var/tmp` 누락 가능성을 지적했습니다 [CachyOS-PKGBUILDS#2176](https://github.com/CachyOS/CachyOS-PKGBUILDS/issues/2176).
- CachyOS 포럼에서도 `nvidia-open 620.73.04` + Ampere(RTX 3060 Ti) 환경에서 절전 복귀 또는 화면 잠금 해제 후 DisplayPort `"No Signal"`과 `drmModeAtomicCommit: Invalid argument` 폭주가 보고되었습니다 [CachyOS Forum#20329](https://discuss.cachyos.org/t/black-screen-after-monitor-power-off-on-lock-screen-kde-plasma-6-wayland-nvidia-displayport/20329).
- 커널 경계 측면에서 `linux-cachyos 7.3.3`–`7.3.5` + `nvidia-open 620.73.04` 조합의 AMD Ryzen 절전 복귀 실패가 동일 드라이버의 `linux-cachyos-lts 6.18.60`에서는 17회 연속 무오류로 통과된 사례가 보고되었습니다 [linux-cachyos#1078](https://github.com/CachyOS/linux-cachyos/issues/1078).
- CachyOS `nvidia-utils 620.85.02` 및 `linux-cachyos 7.3.10` 패키지가 `nvidia-open`에 얹는 자체 패치 3종은 DSC 1.1 테이블·VR 헤드셋·RM API DMA 매핑 데드락 수정뿐이며, S3 절전 복귀 패치는 포함되어 있지 않습니다 [CachyOS-PKGBUILDS PKGBUILD](https://github.com/CachyOS/CachyOS-PKGBUILDS/blob/master/nvidia/nvidia-utils/PKGBUILD).

### CachyOS의 NVIDIA 절전·전력 관리 기본값

- CachyOS `nvidia-utils`는 `595.45.04-1` 이후 업그레이드 시 `nvidia-{suspend,resume,hibernate,suspend-then-hibernate}.service`를 자동 비활성화하며, `NVreg_PreserveVideoMemoryAllocations`나 `NVreg_TemporaryFilePath`를 별도로 설정하지 않고 드라이버 기본값(`UseKernelSuspendNotifiers=1`, `PreserveVideoMemoryAllocations=2`, tmpfs 백킹)에 의존합니다 [CachyOS-PKGBUILDS PKGBUILD](https://github.com/CachyOS/CachyOS-PKGBUILDS/blob/master/nvidia/nvidia-utils/PKGBUILD).
- CachyOS `nvidia-utils`는 `SYSTEMD_SLEEP_FREEZE_USER_SESSIONS=false` 드롭인을 기본 배포합니다 [systemd-suspend-override.conf](https://github.com/CachyOS/CachyOS-PKGBUILDS/blob/master/nvidia/nvidia-utils/systemd-suspend-override.conf).
- `CachyOS-Settings`는 2026년 4~9월에 `nvidia.conf`에서 S0ix, `UsePageAttributeTable`, `DynamicPowerManagement=0x02`를 모두 제거했으나 [CachyOS-Settings#270](https://github.com/CachyOS/CachyOS-Settings/issues/270), `/usr/lib/udev/rules.d/71-nvidia.rules`가 데스크톱 NVIDIA GPU에도 `ATTR{power/control}="auto"`를 계속 적용하고 있습니다 [71-nvidia.rules](https://github.com/CachyOS/CachyOS-Settings/blob/master/usr/lib/udev/rules.d/71-nvidia.rules).
- `options nvidia_drm fbdev=0`과 `pcie_aspm.policy=powersupersave`는 모두 CachyOS 기본값이 아닌 로컬 커스텀 설정입니다 [linux-cachyos config](https://github.com/CachyOS/linux-cachyos/blob/master/linux-cachyos/config).

---

## 3. NVIDIA `open-gpu-kernel-modules` 620.x 및 커널 DRM 원인 분석

### 핵심 원인 A: `nvidia-open 620.x`의 S3 복귀 및 DPMS-선행 `Flip event timeout` / `nv_flip == NULL` 회귀

- **`NVIDIA/open-gpu-kernel-modules#1361`** (`615.71.09`~`620.85.02`, 미해결): DPMS off/on·절전 진입·복귀·컴포지터 종료 시 `nv_drm_atomic_commit()`이 헤드당 3초 타임아웃을 대기하며 `Flip event timeout on head K`와 `WARNING: nvidia-drm/nvidia-drm-crtc.h:371 at __nv_drm_handle_flip_event` (`nv_flip == NULL`)를 발생시킵니다 [NVIDIA#1361](https://github.com/NVIDIA/open-gpu-kernel-modules/issues/1361). CachyOS `7.3.7-2` + `nvidia-open 620.85.02` + KWin Wayland 환경에서도 동일한 라인 번호(`nvidia-drm-crtc.h:371`, `hewal-dev`, 2026-12-04)로 재현이 확인되었습니다 [NVIDIA#1361](https://github.com/NVIDIA/open-gpu-kernel-modules/issues/1361).
- **`NVIDIA/open-gpu-kernel-modules#1637`** (`620.70.06`~`620.85.02`, Linux `6.18`–`7.3.8`, Ampere GA102/GA104·Ada, 2026-12-05~20, 미해결): `615.78.08`에서 `620.x`로 올린 뒤 발생하는 대규모 S3 `deep` 복귀 회귀로, 두 가지 발현 형태가 모두 대상 PC의 이력과 정확히 일치합니다 [NVIDIA#1637](https://github.com/NVIDIA/open-gpu-kernel-modules/issues/1637).
  1. **하드 행 변종 (`fbdev=1`)**: `nv_pm_notifier()` → `drm_fb_helper_set_suspend_unlocked()` → `EvoCheckNotifier()`/GSP RPC 데드락(및 `PR #1646`의 `console_lock` ↔ `nvkms_pm_lock` AB-BA 데드락)으로 복귀가 완전히 멈춥니다 [NVIDIA#1637](https://github.com/NVIDIA/open-gpu-kernel-modules/issues/1637) [NVIDIA PR#1646](https://github.com/NVIDIA/open-gpu-kernel-modules/pull/1646). 이는 사용자가 **2026-12-05** `/etc/modprobe.d/90-nvidia-no-fbdev.conf`에 남긴 주석과 완벽히 일치합니다.
  2. **소프트 모니터 소실 변종 (`620.85.02`, `Organized92` 12/18 & `brmoretti` 12/17)**: **절전 진입 전 DPMS 화면 꺼짐이 선행될 때** `Flip event timeout` + `nvidia-drm-crtc.h:371` (`nv_flip == NULL`)이 기록되며, 이후 S3 복귀 자체는 Xid 없이 끝나지만 디스플레이 출력이 영구 소실(`There are no outputs - creating placeholder screen`)됩니다 [NVIDIA#1637](https://github.com/NVIDIA/open-gpu-kernel-modules/issues/1637). `brmoretti`는 절전 전 화면 꺼짐을 비활성화하자 6/6 정상 복귀했음을 보고했습니다 [NVIDIA#1637](https://github.com/NVIDIA/open-gpu-kernel-modules/issues/1637). 대상 PC의 `powerdevilrc`는 화면 꺼짐 10분(`600s`) → 자동 절전 30분(`1800s`)으로 설정되어 있어 **모든 자동 절전이 항상 DPMS 꺼짐 뒤에 진입**합니다.

### 핵심 원인 B: `nvidia-open 620.x` VRAM 보존/복원 경로의 `Failed to allocate NVKMS memory for GEM object` 회귀

- **`ublue-os/bazzite#6447`** (`nvidia-open 620.73.04`, 커널 `7.3.5`, S3 `deep`, KDE Wayland): `615.78.08`에서는 정상이었으나 `620.73.04`에서 S3 복귀 직후 모니터가 무신호 상태에 빠지고 저널에 `Failed to allocate NVKMS memory for GEM object`가 폭주(852건)하는 회귀가 보고되었습니다 [bazzite#6447](https://github.com/ublue-os/bazzite/issues/6447). `NVreg_PreserveVideoMemoryAllocations=0` 설정 시 에러가 852건에서 0건으로 완전히 사라져, 620.x의 VRAM 보존·복원 경로가 복귀 후 NVKMS 할당자 상태를 망가뜨리는 회귀로 지목되었습니다 [bazzite#6447](https://github.com/ublue-os/bazzite/issues/6447).
- **`NVIDIA/open-gpu-kernel-modules#1639`** (`620.73.04`, RTX 3080 Ampere, Wayland DPMS off/wake, 2026-12): DPMS 꺼짐/깨우기에서 `Flip event timeout on head 0` + `nv_flip == NULL` 직후 `Failed to allocate NVKMS memory for GEM object`와 `NV_ERR_NO_MEMORY`(`pmaAllocatePages`/`GspRmAlloc`) 및 EGL 서피스 생성 실패가 연쇄 발생했습니다 [NVIDIA#1639](https://github.com/NVIDIA/open-gpu-kernel-modules/issues/1639).
- **`pop-os/cosmic-comp#2955`** (RTX 3080 GA102, 4K): `PreserveVideoMemoryAllocations=1` 상태에서 S3 복귀 후 VRAM 여유가 부족하거나 할당자가 막히면 `Flip event timeout`에 이어 `Failed to allocate NVKMS memory for GEM object`가 수천 회 폭주하며 4K 스캔아웃 버퍼 할당이 거부됩니다 [cosmic-comp#2955](https://github.com/pop-os/cosmic-comp/issues/2955). 이는 부팅 `-2`의 57,829건 에러 폭주와 동일한 시그니처입니다.
- 참고로 `PreserveVideoMemoryAllocations=2`와 `UseKernelSuspendNotifiers=1`은 `nvidia-open 615+`/`620.85.02`의 공식 기본값이며, 커널 suspend notifier를 통해 VRAM을 자동 보존하므로 `nvidia-suspend/resume.service`는 공식적으로 불필요합니다 [nv-reg.h](https://raw.githubusercontent.com/NVIDIA/open-gpu-kernel-modules/main/kernel-open/nvidia/nv-reg.h) [NVIDIA 620.85.02 README Ch.20](https://download.nvidia.com/XFree86/Linux-x86_64/620.85.02/README/powermanagement.html). 다만 `NVreg_TemporaryFilePath`가 비어 있으면 open 모듈은 tmpfs를 사용하며, 공식 README는 성능·안정성상 비-tmpfs(`/var/tmp`)를 권장합니다 [NVIDIA 620.85.02 README Ch.20](https://download.nvidia.com/XFree86/Linux-x86_64/620.85.02/README/powermanagement.html) [NVIDIA#1457](https://github.com/NVIDIA/open-gpu-kernel-modules/issues/1457).

### 증폭 요인 C: `fbdev=0` + `nvidia-sleep.sh` 미실행 조합의 구조적 공백

- `620.85.02`의 `nvidia-drm-drv.c` 소스 코드에서 `nv_drm_suspend_resume()`은 `drm_mode_config_reset(dev)`으로 모든 헤드를 초기화한 뒤, **절전 전후 VT 전환(`chvt`)이 발생해 클라이언트가 모드를 복원할 것**을 전제합니다 [nvidia-drm-drv.c](https://raw.githubusercontent.com/NVIDIA/open-gpu-kernel-modules/main/kernel-open/nvidia-drm/nvidia-drm-drv.c).
- 그러나 `pm_vt_switch_required(dev->dev, true)`는 **`if (nv_drm_fbdev_module_param && ...)` 블록 내부에서만 호출**되며, `nv_drm_reprobe_connectors()` 강제 재프로브 워크어라운드는 `isSocDgpuDisplayNeedingWar`(SoC 제품)에만 제한되어 데스크톱 RTX 3090에서는 실행되지 않습니다 [nvidia-drm-drv.c](https://raw.githubusercontent.com/NVIDIA/open-gpu-kernel-modules/main/kernel-open/nvidia-drm/nvidia-drm-drv.c).
- 따라서 현재 PC처럼 **`fbdev=0` + `nvidia-suspend/resume.service` 비활성** 상태에서는 (1) 복귀 시 커널/스크립트 기반 VT 전환도 없고, (2) 데스크톱 dGPU 커넥터 강제 재프로브도 없으며(특히 HDMI는 NVKMS가 `nvRmResumeDP()`처럼 자동 재탐지하지 않음 [NVIDIA Forum#391844](https://forums.developer.nvidia.com/t/hdmi-output-never-recovers-after-suspend-resume-monitor-wakes-no-signal-until-physical-replug-rtx-4070-620-70-06-kde-plasma-wayland/391844)), (3) KWin이 `EGL_BAD_CONTEXT`로 종료된 뒤 **화면을 넘겨받을 `fb0`(fbcon)조차 없어** TTY 복구 화면 없이 완전한 모니터 무신호에 빠집니다.

---

## 4. KWin 6.8.4 (Wayland) 요인 및 배제된 가설

### KWin 6.8.4의 역할 (2차 붕괴 경로)

- 부팅 `-1` 복귀 19초 뒤(`13:15:39`), KWin이 출력 구성을 적용하려다 `A graphics reset attributable to the current GL context occurred.` → `EglGbmLayerSurface::renderTestBuffer: failed to make opengl context current` → `EGL_BAD_CONTEXT`를 맞고 스스로 종료(`We are going to quit KWin now as it is broken`)했습니다. 이는 커널/드라이버 측 GPU·EGL 컨텍스트 손실에 뒤이은 컴포지터 붕괴입니다 [NVIDIA Forum#368627](https://forums.developer.nvidia.com/t/graphical-corruption-after-suspend-resume-with-nvidia-xid-13-595-71-05/368627) [egl-wayland#183](https://github.com/NVIDIA/egl-wayland/issues/183).
- KWin 6.8.4 자체에는 `LockOnResume` 시 `kscreenlocker_greet` 초기화 전에 250ms DPMS 페이드가 출력을 꺼서 NVIDIA DP 복귀 시 EGL 스왑이 깨지는 미병합 이슈(`MR !10609`) [KWin MR!10609](https://invent.kde.org/plasma/kwin/-/merge_requests/10609)와, 6.8.4 이후(2026-12-14) 수정된 `DRM master` 보유 레이스(`Bug 530309`) [KDE Bug 530309](https://bugs.kde.org/show_bug.cgi?id=530309)가 존재합니다. 다만 `Bug 530309`의 영구 master 유지는 AMD iGPU(`libdrm_amdgpu`) 특이 경로였고, 부팅 `-1`은 잠금 20분 뒤 절전 진입이어서 `MR !10609`의 직접 트리거와는 시간차가 있습니다.
- 또한 NVIDIA RTX 3090의 615/620 DisplayPort 0바이트 EDID·핫플러그 누락 버그(`NVIDIA#1371`, Arch `#314987`)는 듀얼 4K(DP+HDMI) 환경에서 `There are no outputs - creating placeholder screen` 발생 확률을 높입니다 [NVIDIA#1371](https://github.com/NVIDIA/open-gpu-kernel-modules/issues/1371) [Arch Forum#314987](https://bbs.archlinux.org/viewtopic.php?id=314987).

### 이번 2건의 직접 원인으로 보기 어려운 요인 (배제·구분)

- **`pcie_aspm.policy=powersupersave` (직접 원인 아님, 잠재 위험)**: AMD Ryzen 5000(Starship/Matisse) 루트 포트에서 `powersupersave`가 `ASPM_L1.1`을 활성화해 D3cold→D0 복귀 실패를 일으키는 업스트림 보고가 있으나 [LKML 2026-05-07](https://lkml.iu.edu/2605.0/10905.html), 그 경우 `Unable to change power state ... device inaccessible` / `Xid 79`가 발생합니다 [NVIDIA#1470](https://github.com/NVIDIA/open-gpu-kernel-modules/issues/1470). 이번 부팅 `-1`에서는 `pci_pm_resume`이 모두 `0`으로 성공했고 PCIe AER/Xid가 0건이므로 이번 장애의 직접 원인은 아닙니다.
- **`simpledrm` 충돌 (배제)**: `fbdev=0`이 최신 커널에서 `simpledrm`(`card0`) 잔류 충돌을 일으킬 수 있다는 KDE/Arch 보고가 있으나 [KDE Bug 511646](https://bugs.kde.org/show_bug.cgi?id=511646) [Arch Forum#311048](https://bbs.archlinux.org/viewtopic.php?id=311048), 현재 로컬 `/dev/dri`에는 `card0`(`nvidia`) 하나만 존재하므로 `simpledrm` 충돌은 아닙니다.
- **`gpu_unlock` DKMS (가능성 낮음)**: 부팅 초기에만 동작하며 suspend/resume PM 콜백이 없습니다(단 `610.43.03` 펌웨어 에셋과 `620.85.02` 간 장기 상호작용은 관찰 필요).

---

## 5. 원인 종합 및 권장 대응·검증 방안

| 순위 | 요인 | 역할 | 근거 |
|---|---|---|---|
| **1 (근본)** | **`nvidia-open 620.85.02` + `linux-cachyos 7.3.x` S3 VRAM 보존/복원 및 `nvidia-drm` 플립 회귀** | 부팅 `-2` NVKMS GEM 할당 폭주 및 부팅 `-1` `Flip event timeout`/`nv_flip == NULL`→EGL 붕괴 유발 | 로컬 로그 + `#1637`, `#1361`, `#1639`, `bazzite#6447`, `CachyOS-PKGBUILDS#2176` |
| **2 (증폭)** | **`options nvidia_drm fbdev=0` + `nvidia-suspend/resume.service` 비활성** | VT 전환·커넥터 재프로브·fbcon 안전망 부재 → KWin 종료 시 화면·TTY 영구 무신호 | `90-nvidia-no-fbdev.conf`, `/sys/class/graphics/fb0` 부재, `nvidia-drm-drv.c` |
| **3 (촉발)** | **PowerDevil `화면 끄기(10분) → 자동 절전(30분)` 순서** | 모든 자동 절전이 DPMS 꺼짐(`Flip event timeout` 유발) 이후에 진입 | `~/.config/powerdevilrc` + `#1637` (`brmoretti` 재현) |
| **4 (잠재)** | `TemporaryFilePath=""` (tmpfs), `pcie_aspm.policy=powersupersave`, `71-nvidia.rules` (`power/control=auto`) | 24GB VRAM 보존 압력·AMD B550 PCIe L1SS 잠재 리스크 | `NVIDIA#1457`, `CachyOS-PKGBUILDS#2176`, `LKML 2026-05-07` |

### 권장 조치 및 검증 순서 (안정성·영향도 순)

1. **즉시 우회 (가장 빠른 안정화 테스트 — 설정 변경 최소)**:
   - KDE 전원 관리에서 자동 절전 전 DPMS 화면 꺼짐이 먼저 작동하지 않도록 조정(`TurnOffDisplayIdleTimeoutSec`를 자동 절전과 같거나 끄기)하여 `#1637`의 DPMS-선행 트리거를 차단하고, S3 절전/복귀를 3~5회 반복 검증합니다.
   - `journald` 용량 상한을 50M에서 상향(`/etc/systemd/journald.conf.d/10-size.conf`, 예: `SystemMaxUse=500M`)해 에러 폭주 시 직전 장애 원인이 유실되지 않도록 확보합니다.
2. **드라이버/커널 회귀 회피 (근본 해결 전까지 권장)**:
   - 이미 설치된 **`linux-cachyos-lts 6.18.67-1`**로 부팅해 `7.3.x` 경계 이슈(`linux-cachyos#1078`)를 분리 검증합니다.
   - `620.85.02`에서 계속 재현되면 업스트림 수정(`#1637`·`PR #1646`·`#1361`)이 들어오기 전까지 **안정 확인된 `615.78.08` 계열 다운그레이드** 또는 `/etc/modprobe.d/`에 `NVreg_TemporaryFilePath=/var/tmp` 지정(필요 시 `CachyOS-PKGBUILDS#2176` 방식의 `NVreg_UseKernelSuspendNotifiers=0` + `NVreg_PreserveVideoMemoryAllocations=1` + `nvidia-{suspend,resume,hibernate}.service` 재활성화, 또는 `bazzite#6447` 진단용 `PreserveVideoMemoryAllocations=0` A/B 테스트)을 검토합니다.
3. **`fbdev=0` 및 `powersupersave` 정리**:
   - `620.x` 회귀가 해소(또는 `615.x` 롤백)되면 `90-nvidia-no-fbdev.conf`(`fbdev=0`)를 제거해 `pm_vt_switch_required`와 TTY fbcon 복구 경로를 되살리는 것이 바람직합니다.
   - `pcie_aspm.policy=powersupersave`는 `sudo lspci -vv -s 00:03.1; sudo lspci -vv -s 0a:00.0`로 L1.1/L1.2 활성 여부를 확인한 뒤, 안정성이 최우선이라면 `powersave` 또는 기본값으로 낮추는 것을 권장합니다.

---

## 미해결

1. **부팅 `-2`의 최초 트리거 구간 유실**: `SystemMaxUse=50M` 제한과 `nv_drm_gem_alloc_nvkms_memory_ioctl` 57,829줄 폭주가 겹쳐 `2026-12-21 09:47:22` 이전 로그(부팅 `-2`의 절전 진입·복귀 시각 및 선행 이벤트)가 영구 삭제되어 직접 확인하지 못했습니다.
2. **RTX 3090 + ASUS B550 링크의 실제 ASPM L1SS 활성 여부**: 비권한 `lspci -vv`에서는 `LnkCap`/`LnkCtl`/`L1SubCtl1` 필드가 출력되지 않아, `pcie_aspm.policy=powersupersave`가 현재 링크에 실제로 L1.1/L1.2를 걸었는지 로컬 확인이 필요합니다(`sudo lspci -vv -s 00:03.1 -s 0a:00.0`).
3. **`nvidia 620.85.02` 공식 릴리스 노트 원문 미확인**: NVIDIA 공식 다운로드 상세 페이지(`nvidia.com/en-us/drivers/details/289118/`)가 동적 템플릿 오류를 반환해 620.73.04→620.85.02 간 공식 변경 목록 원문을 확인하지 못했습니다(패키징 요약상 `"Minor bug fixes and improvements"`).
4. **CachyOS의 `UseKernelSuspendNotifiers=1` vs 레거시 `nvidia-suspend.service` 논쟁**: `CachyOS-PKGBUILDS#2176`에서는 레거시 서비스 + `NVreg_TemporaryFilePath=/var/tmp`로 해결된 사례가 있으나, `NVIDIA#1637` 댓글에서는 `620.x`의 `fbdev=1` 하드 행이 `UseKernelSuspendNotifiers=0`에서도 동일하게 재현된다고 상반되게 보고되었습니다. 따라서 `NVreg_UseKernelSuspendNotifiers=0` 전환만으로 모든 620.x 회귀가 해결되는지는 로컬 A/B 테스트가 필요합니다.
