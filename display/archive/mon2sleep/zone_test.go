package main

import "testing"

func TestWakeZone(t *testing.T) {
	const w, h = 2954, 1662
	cases := []struct {
		name    string
		screens []Screen
		side    string
		from    float64
		to      float64
	}{
		{"target above (current desk)", []Screen{
			{"HDMI-A-1", Rect{0, 0, w, h}}, {"DP-3", Rect{0, h, w, h}}}, "top", 0, 1},
		{"target below", []Screen{
			{"HDMI-A-1", Rect{0, h, w, h}}, {"DP-3", Rect{0, 0, w, h}}}, "bottom", 0, 1},
		{"target left", []Screen{
			{"HDMI-A-1", Rect{0, 0, w, h}}, {"DP-3", Rect{w, 0, w, h}}}, "left", 0, 1},
		{"target right, half offset", []Screen{
			{"HDMI-A-1", Rect{w, h / 2, w, h}}, {"DP-3", Rect{0, 0, w, h}}}, "right", 0.5, 1},
		{"gap: nearest, full edge", []Screen{
			{"HDMI-A-1", Rect{w + 100, 0, w, h}}, {"DP-3", Rect{0, 0, w, h}}}, "right", 0, 1},
	}
	for _, c := range cases {
		z, err := wakeZone(c.screens, "HDMI-A-1", 0.2)
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if z.Neighbor != "DP-3" || z.Side != c.side || abs(z.From-c.from) > 0.01 || abs(z.To-c.to) > 0.01 {
			t.Errorf("%s: got %+v", c.name, *z)
		}
	}
}

func abs(f float64) float64 {
	if f < 0 {
		return -f
	}
	return f
}
