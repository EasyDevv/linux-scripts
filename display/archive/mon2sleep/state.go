package main

import (
	"encoding/json"
	"errors"
	"os"
	"time"
)

type Rect struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
	W float64 `json:"w"`
	H float64 `json:"h"`
}

type Screen struct {
	Name string `json:"name"`
	Rect
}

// SavedWindow is a window that was on the target when it was turned off.
type SavedWindow struct {
	ID         string `json:"id"`
	Class      string `json:"cls"`
	Rect              // geometry on the target
	Max        int    `json:"max"` // KWin maximizeMode: 1 vertical, 2 horizontal, 3 both
	Fullscreen bool   `json:"fs"`
	Minimized  bool   `json:"min"`
	// Evac is where KWin put the window after the target went away. A window
	// whose geometry no longer matches Evac was moved by the user: leave it.
	Evac *Rect `json:"ev,omitempty"`
}

// OutputPos is one enabled output's place in the layout before turning off.
type OutputPos struct {
	Name     string `json:"name"`
	X        int    `json:"x"`
	Y        int    `json:"y"`
	Priority int    `json:"priority"`
}

// Zone is the wake strip on the output next to where the target was.
type Zone struct {
	Neighbor string  `json:"neighbor"`
	Side     string  `json:"side"` // where the target sat: top, bottom, left, right
	Depth    float64 `json:"depth"`
	From     float64 `json:"from"` // span along the shared edge, 0..1 of the neighbour
	To       float64 `json:"to"`
}

type State struct {
	Sleeping bool          `json:"sleeping"`
	Target   string        `json:"target,omitempty"`
	Since    time.Time     `json:"since,omitzero"`
	Layout   []OutputPos   `json:"layout,omitempty"`
	Zone     *Zone         `json:"zone,omitempty"`
	Windows  []SavedWindow `json:"windows,omitempty"`
}

func loadState() State {
	var st State
	data, err := os.ReadFile(statePath())
	if errors.Is(err, os.ErrNotExist) {
		return st
	}
	if err != nil || json.Unmarshal(data, &st) != nil {
		return State{}
	}
	return st
}

func saveState(st State) error { return writeJSON(statePath(), st) }
