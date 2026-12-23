package main

import (
	"errors"
	"os"
	"strings"
	"testing"
	"time"
)

func TestEmuArgs(t *testing.T) {
	_, o, err := command(strings.Fields("emu start --avd bench --dns 192.0.2.53"))
	if err != nil {
		t.Fatal(err)
	}
	got := strings.Join(emuArgs(o, "5554"), " ")
	for _, want := range []string{"-avd bench", "-gpu host", "-no-window", "-dns-server 192.0.2.53"} {
		if !strings.Contains(got, want) {
			t.Errorf("%q lacks %q", got, want)
		}
	}
	_, o, _ = command(strings.Fields("emu start --avd bench --gpu swiftshader_indirect --window"))
	got = strings.Join(emuArgs(o, "5554"), " ")
	if !strings.Contains(got, "-gpu swiftshader_indirect") || strings.Contains(got, "-no-window") {
		t.Errorf("flags ignored: %q", got)
	}
}

func TestEmuStatusNamesTheCrash(t *testing.T) {
	if c := emuCause("Boot completed\ngles_v2_imp.cpp:glGetString:2882 error null ctx\n"); !strings.Contains(c, "GPU") {
		t.Fatalf("cause %q", c)
	}
	if c := emuCause("Boot completed"); c != "" {
		t.Fatalf("made up a cause: %q", c)
	}
	t.Setenv("DROID_CACHE", t.TempDir())
	r := func(time.Duration, ...string) (string, error) { return "List of devices attached\n", nil }
	_, o, _ := command([]string{"emu", "status"})
	var de DeviceError
	if err := emuCmd(o, r); !errors.As(err, &de) {
		t.Fatalf("a missing emulator must be exit 3, got %v", err)
	}
}

func TestDroidWakesAPausedEmulatorAndSetsItsClock(t *testing.T) {
	t.Setenv("DROID_CACHE", t.TempDir())
	var calls []string
	r := func(_ time.Duration, args ...string) (string, error) {
		calls = append(calls, strings.Join(args, " "))
		return "OK\n", nil
	}
	d := Device{"emulator-5554", r}
	if err := emuTouch(d); err != nil || len(calls) != 0 {
		t.Fatalf("a running emulator needs nothing: %v %v", err, calls)
	}
	if err := os.WriteFile(emuFile(d.Serial, "paused"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := emuTouch(d); err != nil {
		t.Fatal(err)
	}
	if len(calls) != 2 || !strings.Contains(calls[0], "avd resume") || !strings.Contains(calls[1], "date @") {
		t.Fatalf("calls %q", calls)
	}
	if emuExists(emuFile(d.Serial, "paused")) {
		t.Fatal("still marked paused")
	}
}

func TestReapLeavesAnEmulatorStartedAgain(t *testing.T) {
	t.Setenv("DROID_CACHE", t.TempDir())
	r := func(_ time.Duration, args ...string) (string, error) {
		t.Fatalf("touched the device: %v", args)
		return "", nil
	}
	if err := emuReap(Device{"emulator-5554", r}); err != nil {
		t.Fatal(err)
	}
}

func TestEmuStartRefusesAnotherAVD(t *testing.T) {
	t.Setenv("DROID_CACHE", t.TempDir())
	r := func(_ time.Duration, args ...string) (string, error) {
		if args[0] == "devices" {
			return "List of devices attached\nemulator-5554 device model:sdk\n", nil
		}
		return "other\r\nOK\r\n", nil
	}
	_, o, _ := command(strings.Fields("emu start --avd bench"))
	if err := emuCmd(o, r); err == nil || !strings.Contains(err.Error(), "other") {
		t.Fatalf("got %v", err)
	}
}
