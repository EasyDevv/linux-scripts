package main

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// An emulator is ready in three ways, fastest first: a paused one resumes in ~20 ms, a stopped one
// loads its snapshot in ~4 s, and one without a valid snapshot boots cold and then saves it.
//
// `emu pause` freezes the guest (no CPU) and leaves a small user service that stops it after --idle, so its
// memory comes back. Any droid call to a paused emulator wakes it and pushes that stop further out.
// The guest clock stands still during a pause or in a snapshot, so waking sets it from the host.

// emuGPU: the host GPU is the lightest, but needs emulator 37.3.10 or newer; before it gfxstream
// crashed when an app was force-stopped (google/gfxstream#192). emu-soak.sh measures that.
const emuGPU = "host"

const emuSnapshot = "droid-ready"

func emuSDK() string {
	if sdk := os.Getenv("ANDROID_HOME"); sdk != "" {
		return sdk
	}
	return "/opt/android-sdk"
}

func emuArgs(o opts, port string) []string {
	gpu := o.val["gpu"]
	if gpu == "" {
		gpu = emuGPU
	}
	args := []string{"-avd", o.val["avd"], "-port", port, "-gpu", gpu, "-no-audio", "-no-boot-anim", "-no-snapshot-save"}
	if !o.flag["window"] {
		args = append(args, "-no-window")
	}
	if dns := o.val["dns"]; dns != "" {
		args = append(args, "-dns-server", dns)
	}
	return args
}

// emuCause names why an emulator died from the end of its log, or "".
func emuCause(log string) string {
	lines := strings.Split(strings.TrimSpace(log), "\n")
	if len(lines) > 5 {
		lines = lines[len(lines)-5:]
	}
	tail := strings.Join(lines, "\n")
	switch {
	case strings.Contains(tail, "error null ctx"):
		return "the host GPU renderer crashed (gfxstream null ctx); update the emulator or start it with `--gpu swiftshader_indirect`"
	case strings.Contains(tail, "Running multiple emulators with the same AVD"):
		return "this AVD already runs on another port or adb server"
	}
	return ""
}

func emuState(r Runner, serial string) string {
	out, _ := r(10*time.Second, "devices", "-l")
	for _, d := range ParseDevices(out) {
		if d.Serial == serial {
			return d.State
		}
	}
	return ""
}

// emuBooted also asks the package manager: right after sys.boot_completed an install or `am start`
// can still fail.
func emuBooted(d Device) bool {
	out, err := d.Shell(5*time.Second, "getprop sys.boot_completed; pm path android")
	return err == nil && strings.HasPrefix(out, "1") && strings.Contains(out, "package:")
}

// emuFile is one of an emulator's host files: "log", "paused" (it is frozen), "idle" (armed: holds
// the idle time, its mtime is the last droid call) or "snapshot-AVD" (what the snapshot was made with).
func emuFile(serial, kind string) string {
	return filepath.Join(nodeCacheDir(), "emu-"+strings.TrimPrefix(serial, "emulator-")+"."+kind)
}

func emuExists(path string) bool { _, err := os.Stat(path); return err == nil }

func emuCmd(o opts, r Runner) error {
	port := o.val["port"]
	if port == "" {
		port = "5554"
	}
	d := Device{"emulator-" + port, r}
	if len(o.pos) != 1 {
		return errors.New("emu needs start --avd NAME, pause, stop or status")
	}
	switch o.pos[0] {
	case "start":
		return emuStart(o, d, port)
	case "pause":
		return emuPause(o, d, port)
	case "reap":
		return emuReap(d)
	case "stop":
		if emuState(r, d.Serial) == "" {
			emuForget(d.Serial)
			emit(o, d.Serial+" is not running", map[string]any{"serial": d.Serial, "stopped": false})
			return nil
		}
		if err := emuStop(d); err != nil {
			return err
		}
		emit(o, d.Serial+" stopped", map[string]any{"serial": d.Serial, "stopped": true})
		return nil
	case "status":
		state := emuState(r, d.Serial)
		if state == "device" && emuExists(emuFile(d.Serial, "paused")) {
			emit(o, d.Serial+" paused; any droid command wakes it", map[string]any{"serial": d.Serial, "paused": true})
			return nil
		}
		if state == "device" && emuBooted(d) {
			emit(o, d.Serial+" ready", map[string]any{"serial": d.Serial, "paused": false})
			return nil
		}
		return emuDown(d, orQ(state))
	}
	return fmt.Errorf("unknown emu command %q: start --avd NAME, pause, stop or status", o.pos[0])
}

func emuDown(d Device, state string) error {
	logPath := emuFile(d.Serial, "log")
	log, _ := os.ReadFile(logPath)
	msg := fmt.Sprintf("%s is not ready (adb: %s); log %s", d.Serial, state, logPath)
	if c := emuCause(string(log)); c != "" {
		msg += ": " + c
	}
	return devErr("%s", msg)
}

func emuForget(serial string) {
	os.Remove(emuFile(serial, "paused"))
	os.Remove(emuFile(serial, "idle"))
}

func emuStop(d Device) error {
	_, _ = d.run(10*time.Second, "-s", d.Serial, "emu", "kill")
	for end := time.Now().Add(20 * time.Second); time.Now().Before(end); time.Sleep(100 * time.Millisecond) {
		if emuState(d.run, d.Serial) == "" {
			emuForget(d.Serial)
			return nil
		}
	}
	return devErr("%s did not stop in 20s: end its qemu-system process", d.Serial)
}

// emuPause freezes the guest and stops the emulator once no droid call came for --idle.
func emuPause(o opts, d Device, port string) error {
	idle := 10 * time.Minute
	if s := o.val["idle"]; s != "" {
		v, err := time.ParseDuration(s)
		if err != nil {
			return fmt.Errorf("--idle %q: %v", s, err)
		}
		idle = v
	}
	if emuState(d.run, d.Serial) != "device" {
		return emuDown(d, orQ(emuState(d.run, d.Serial)))
	}
	if err := os.WriteFile(emuFile(d.Serial, "idle"), []byte(idle.String()), 0o644); err != nil {
		return err
	}
	if err := emuWatch(port); err != nil {
		// Nothing would ever stop it: give the memory back now.
		if serr := emuStop(d); serr != nil {
			return serr
		}
		return devErr("nothing to stop it later (%v): stopped %s instead of pausing it", err, d.Serial)
	}
	if out, err := d.run(10*time.Second, "-s", d.Serial, "emu", "avd", "pause"); err != nil || !strings.Contains(out, "OK") {
		return devErr("pause %s: %s", d.Serial, firstLine(out))
	}
	if err := os.WriteFile(emuFile(d.Serial, "paused"), nil, 0o644); err != nil {
		return err
	}
	emit(o, fmt.Sprintf("%s paused; it stops after %s without a droid call", d.Serial, idle), map[string]any{"serial": d.Serial, "idleMs": idle.Milliseconds()})
	return nil
}

// emuWatch keeps one `droid emu reap` per port running as a user service, apart from this shell.
func emuWatch(port string) error {
	unit := "droid-emu-" + port
	if exec.Command("systemctl", "--user", "--quiet", "is-active", unit).Run() == nil {
		return nil // it reads the idle file again by itself
	}
	self, err := os.Executable()
	if err != nil {
		return err
	}
	adb, err := exec.LookPath("adb")
	if err != nil {
		return err
	}
	args := []string{"--user", "--quiet", "--collect", "--unit=" + unit, "--setenv=PATH=" + filepath.Dir(adb) + ":/usr/bin"}
	for _, k := range []string{"ANDROID_ADB_SERVER_PORT", "DROID_CACHE"} {
		if v := os.Getenv(k); v != "" {
			args = append(args, "--setenv="+k+"="+v)
		}
	}
	args = append(args, self, "emu", "reap", "--port", port)
	if out, err := exec.Command("systemd-run", args...).CombinedOutput(); err != nil {
		return fmt.Errorf("systemd-run: %s", firstLine(string(out)))
	}
	return nil
}

// emuReap waits until no droid call came for the idle time and stops the emulator. It ends when the
// idle file goes: the emulator was started again or stopped.
func emuReap(d Device) error {
	path := emuFile(d.Serial, "idle")
	for {
		raw, err := os.ReadFile(path)
		if err != nil {
			return nil
		}
		idle, err := time.ParseDuration(string(raw))
		if err != nil {
			return err
		}
		st, err := os.Stat(path)
		if err != nil {
			return nil
		}
		left := idle - time.Since(st.ModTime())
		if left <= 0 {
			return emuStop(d)
		}
		time.Sleep(min(left, 10*time.Second))
	}
}

// emuTouch runs before any device command: it wakes a paused emulator and counts as activity.
func emuTouch(d Device) error {
	if !strings.HasPrefix(d.Serial, "emulator-") {
		return nil
	}
	now := time.Now()
	_ = os.Chtimes(emuFile(d.Serial, "idle"), now, now)
	if !emuExists(emuFile(d.Serial, "paused")) {
		return nil
	}
	return emuWake(d)
}

func emuWake(d Device) error {
	if out, err := d.run(10*time.Second, "-s", d.Serial, "emu", "avd", "resume"); err != nil || !strings.Contains(out, "OK") {
		os.Remove(emuFile(d.Serial, "paused"))
		return devErr("wake %s: %s", d.Serial, firstLine(out))
	}
	os.Remove(emuFile(d.Serial, "paused"))
	return emuClock(d)
}

// emuClock sets the guest clock from the host: TLS, cookies and pairing codes compare the two.
func emuClock(d Device) error {
	_, err := d.Shell(10*time.Second, fmt.Sprintf("su 0 date @%d.%03d >/dev/null", time.Now().Unix(), time.Now().Nanosecond()/1e6))
	return err
}

// emuKey is what a snapshot depends on; another emulator, AVD config or flag set needs a new one.
func emuKey(o opts, port string) string {
	pkg, _ := os.ReadFile(filepath.Join(emuSDK(), "emulator/package.xml"))
	home, _ := os.UserHomeDir()
	config, _ := os.ReadFile(filepath.Join(home, ".android/avd", o.val["avd"]+".avd/config.ini"))
	sum := sha256.New()
	fmt.Fprintf(sum, "%s\x00%s\x00%s", pkg, config, strings.Join(emuArgs(o, port), " "))
	return fmt.Sprintf("%x", sum.Sum(nil))
}

func emuStart(o opts, d Device, port string) error {
	avd := o.val["avd"]
	if avd == "" {
		return errors.New("emu start needs --avd NAME (list: /opt/android-sdk/emulator/emulator -list-avds)")
	}
	t0 := time.Now()
	timeout := 180 * time.Second
	if s := o.val["timeout"]; s != "" {
		v, err := time.ParseDuration(s)
		if err != nil {
			return fmt.Errorf("--timeout %q: %v", s, err)
		}
		timeout = v
	}
	ready := func(how string, started bool) error {
		ms := time.Since(t0).Milliseconds()
		emit(o, fmt.Sprintf("%s ready: %s in %d ms", d.Serial, how, ms), map[string]any{"serial": d.Serial, "started": started, "how": how, "ms": ms})
		return nil
	}
	switch emuState(d.run, d.Serial) {
	case "":
	case "device":
		out, _ := d.run(10*time.Second, "-s", d.Serial, "emu", "avd", "name")
		if name := strings.TrimSpace(firstLine(out)); name != avd {
			return devErr("%s already runs AVD %q, not %q: pass another --port or stop it", d.Serial, name, avd)
		}
		how := "already running"
		if emuExists(emuFile(d.Serial, "paused")) {
			if err := emuWake(d); err != nil {
				return err
			}
			how = "resumed"
		}
		emuForget(d.Serial) // the caller owns it again: no idle stop
		if emuBooted(d) {
			return ready(how, false)
		}
		if err := emuStop(d); err != nil {
			return err
		}
	default: // offline: a crashed or hung emulator
		if err := emuStop(d); err != nil {
			return err
		}
	}
	emuForget(d.Serial)
	keyPath, key := emuFile(d.Serial, "snapshot-"+avd), emuKey(o, port)
	if saved, _ := os.ReadFile(keyPath); string(saved) == key && !o.flag["cold"] {
		if err := emuLaunch(o, d, port, 30*time.Second, "-snapshot", emuSnapshot, "-force-snapshot-load"); err == nil {
			if err := emuClock(d); err != nil {
				return err
			}
			return ready("snapshot", true)
		}
		// A snapshot that does not load is worth nothing: boot cold and make a new one.
		os.Remove(keyPath)
		if emuState(d.run, d.Serial) != "" {
			if err := emuStop(d); err != nil {
				return err
			}
		}
	}
	if err := emuLaunch(o, d, port, timeout, "-no-snapshot-load"); err != nil {
		return err
	}
	for _, k := range []string{"window_animation_scale", "transition_animation_scale", "animator_duration_scale"} {
		if _, err := d.Shell(10*time.Second, "settings put global "+k+" 0"); err != nil {
			return err
		}
	}
	if o.flag["cold"] {
		return ready("cold boot", true)
	}
	time.Sleep(15 * time.Second) // boot jobs still run; do not freeze them into the snapshot
	if out, err := d.run(60*time.Second, "-s", d.Serial, "emu", "avd", "snapshot", "save", emuSnapshot); err == nil && strings.Contains(out, "OK") {
		_ = os.WriteFile(keyPath, []byte(key), 0o644)
	} else {
		fmt.Fprintln(os.Stderr, "note: no snapshot saved ("+firstLine(out)+"); the next start is cold again")
	}
	return ready("cold boot, snapshot saved", true)
}

// emuLaunch starts the process and waits until it is booted, or returns why it is not.
func emuLaunch(o opts, d Device, port string, timeout time.Duration, extra ...string) error {
	logPath := emuFile(d.Serial, "log")
	if err := os.MkdirAll(filepath.Dir(logPath), 0o755); err != nil {
		return err
	}
	log, err := os.Create(logPath)
	if err != nil {
		return err
	}
	defer log.Close()
	// Not `emulator` from PATH: that is the old tools/ binary. Its own session, so it outlives the
	// caller's shell.
	cmd := exec.Command(filepath.Join(emuSDK(), "emulator/emulator"), append(emuArgs(o, port), extra...)...)
	cmd.Stdout, cmd.Stderr = log, log
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return devErr("emulator did not start: %v", err)
	}
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	for end := time.Now().Add(timeout); !emuBooted(d); {
		select {
		case <-exited:
			return emuDown(d, "the emulator exited")
		case <-time.After(100 * time.Millisecond):
		}
		if time.Now().After(end) {
			return emuDown(d, fmt.Sprintf("not booted within %s", timeout))
		}
	}
	return nil
}
