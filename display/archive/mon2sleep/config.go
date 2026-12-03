package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// Config is the user-editable file ~/.config/mon2sleep/config.json.
type Config struct {
	Enabled bool `json:"enabled"`
	// Target is the KScreen output name to turn off (e.g. "HDMI-A-1").
	Target string `json:"target"`
	// IdleMinutes: turn the target off after the cursor has stayed off it this long.
	IdleMinutes float64 `json:"idle_minutes"`
	// WakeZone: depth of the wake strip on the neighbouring output, as a fraction
	// of that output's height (target above/below) or width (target left/right).
	WakeZone float64 `json:"wake_zone"`
	// WakeDwellMs: the cursor must stay in the wake strip this long (0 = instant).
	WakeDwellMs int `json:"wake_dwell_ms"`
	// KeepFullscreen: never turn the target off while it shows a fullscreen window.
	KeepFullscreen bool `json:"keep_fullscreen"`
	// RespectInhibit: never turn off while any app inhibits screen power saving.
	RespectInhibit bool `json:"respect_inhibit"`
}

func defaultConfig() Config {
	return Config{Enabled: true, IdleMinutes: 10, WakeZone: 0.2, KeepFullscreen: true}
}

func (c Config) idle() time.Duration {
	return time.Duration(c.IdleMinutes * float64(time.Minute))
}

func configPath() string {
	dir, err := os.UserConfigDir()
	if err != nil {
		dir = filepath.Join(os.Getenv("HOME"), ".config")
	}
	return filepath.Join(dir, "mon2sleep", "config.json")
}

func statePath() string {
	dir := os.Getenv("XDG_STATE_HOME")
	if dir == "" {
		dir = filepath.Join(os.Getenv("HOME"), ".local", "state")
	}
	return filepath.Join(dir, "mon2sleep", "state.json")
}

// loadConfig reads the config; on first run it writes defaults with the target
// set to the second-priority connected output.
func loadConfig() (Config, error) {
	cfg := defaultConfig()
	data, err := os.ReadFile(configPath())
	if errors.Is(err, os.ErrNotExist) {
		outs, kerr := kscreenOutputs()
		if kerr != nil {
			return cfg, kerr
		}
		cfg.Target = autoTarget(outs)
		if cfg.Target == "" {
			return cfg, fmt.Errorf("no second output found; set \"target\" in %s", configPath())
		}
		return cfg, writeJSON(configPath(), cfg)
	}
	if err != nil {
		return cfg, err
	}
	if err := json.Unmarshal(data, &cfg); err != nil {
		return cfg, fmt.Errorf("%s: %w", configPath(), err)
	}
	if cfg.Target == "" {
		return cfg, fmt.Errorf("\"target\" is empty in %s", configPath())
	}
	if cfg.WakeZone <= 0 || cfg.WakeZone > 1 {
		cfg.WakeZone = 0.2
	}
	if cfg.IdleMinutes <= 0 {
		cfg.IdleMinutes = 10
	}
	return cfg, nil
}

func writeJSON(path string, v any) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, append(data, '\n'), 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
