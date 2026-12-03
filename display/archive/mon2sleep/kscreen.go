package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"os/exec"
	"sort"
	"strings"
)

type KOutput struct {
	Name      string `json:"name"`
	Enabled   bool   `json:"enabled"`
	Connected bool   `json:"connected"`
	Priority  int    `json:"priority"`
	Pos       struct {
		X int `json:"x"`
		Y int `json:"y"`
	} `json:"pos"`
}

func kscreenOutputs() ([]KOutput, error) {
	out, err := exec.Command("kscreen-doctor", "-j").Output()
	if err != nil {
		return nil, fmt.Errorf("kscreen-doctor -j: %w", err)
	}
	var doc struct {
		Outputs []KOutput `json:"outputs"`
	}
	if err := json.Unmarshal(out, &doc); err != nil {
		return nil, fmt.Errorf("kscreen-doctor -j: %w", err)
	}
	return doc.Outputs, nil
}

func findOutput(outs []KOutput, name string) *KOutput {
	for i := range outs {
		if outs[i].Name == name {
			return &outs[i]
		}
	}
	return nil
}

// autoTarget picks the enabled output with the second-highest priority.
func autoTarget(outs []KOutput) string {
	var en []KOutput
	for _, o := range outs {
		if o.Connected && o.Enabled {
			en = append(en, o)
		}
	}
	if len(en) < 2 {
		return ""
	}
	sort.Slice(en, func(i, j int) bool { return en[i].Priority < en[j].Priority })
	return en[1].Name
}

func kscreenApply(args ...string) error {
	out, err := exec.Command("kscreen-doctor", args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("kscreen-doctor %s: %w: %s", strings.Join(args, " "), err, bytes.TrimSpace(out))
	}
	return nil
}

// anyDPMSOff reports whether any screen is blanked (KDE "turn off screen").
func anyDPMSOff() bool {
	out, err := exec.Command("kscreen-doctor", "--dpms", "show").CombinedOutput()
	if err != nil {
		return false
	}
	sc := bufio.NewScanner(bytes.NewReader(out))
	for sc.Scan() {
		if strings.HasSuffix(strings.TrimSpace(sc.Text()), ": off") {
			return true
		}
	}
	return false
}
