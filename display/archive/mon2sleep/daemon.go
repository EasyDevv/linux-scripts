package main

import (
	"fmt"
	"log"
	"math"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/godbus/dbus/v5"
)

type event struct {
	kind  string // region, screens, dwell, cmd
	gen   string
	value string
	reply chan string
}

type Daemon struct {
	conn   *dbus.Conn
	kwin   *KWin
	cfg    Config
	st     State
	events chan event

	gen      int
	region   string
	leftAt   time.Time // when the cursor last left the target (awake)
	retryAt  time.Time // earliest next sleep attempt after a postponement
	lastNote string
}

// bus is the D-Bus object KWin scripts and the CLI call.
type bus struct{ d *Daemon }

func (b bus) Region(gen, region string) *dbus.Error {
	b.d.events <- event{kind: "region", gen: gen, value: region}
	return nil
}

func (b bus) ScreensChanged(gen string) *dbus.Error {
	b.d.events <- event{kind: "screens", gen: gen}
	return nil
}

func (b bus) Report(token, payload string) *dbus.Error {
	b.d.kwin.deliver(token, payload)
	return nil
}

func (b bus) Command(cmd string) (string, *dbus.Error) {
	reply := make(chan string, 1)
	b.d.events <- event{kind: "cmd", value: cmd, reply: reply}
	select {
	case r := <-reply:
		return r, nil
	case <-time.After(30 * time.Second):
		return "", dbus.MakeFailedError(fmt.Errorf("daemon busy"))
	}
}

func runDaemon() error {
	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	conn, err := dbus.ConnectSessionBus()
	if err != nil {
		return err
	}
	defer conn.Close()
	reply, err := conn.RequestName(busName, dbus.NameFlagDoNotQueue)
	if err != nil {
		return err
	}
	if reply != dbus.RequestNameReplyPrimaryOwner {
		return fmt.Errorf("another mon2sleep daemon is running")
	}
	kw, err := newKWin(conn)
	if err != nil {
		return err
	}
	d := &Daemon{conn: conn, kwin: kw, cfg: cfg, st: loadState(), events: make(chan event, 64), leftAt: time.Now()}
	if err := conn.Export(bus{d}, busPath, busIface); err != nil {
		return err
	}
	log.Printf("target=%s idle=%s zone=%.2f enabled=%v sleeping=%v", cfg.Target, cfg.idle(), cfg.WakeZone, cfg.Enabled, d.st.Sleeping)
	d.reconcile()
	d.reloadSensor()

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGTERM, syscall.SIGINT)
	tick := time.NewTicker(5 * time.Second)
	defer tick.Stop()
	n := 0
	for {
		select {
		case ev := <-d.events:
			d.handle(ev)
		case <-tick.C:
			n++
			if n%6 == 0 {
				d.reconcile()
			}
			d.maybeSleep()
		case s := <-sig:
			log.Printf("%s: turning target back on before exit", s)
			if d.st.Sleeping {
				d.wake("daemon exit")
			}
			d.kwin.unload(sensorName)
			return nil
		}
	}
}

func (d *Daemon) note(format string, a ...any) {
	msg := fmt.Sprintf(format, a...)
	if msg != d.lastNote {
		log.Print(msg)
		d.lastNote = msg
	}
}

func (d *Daemon) reloadSensor() {
	d.gen++
	d.region = ""
	params := map[string]any{"gen": fmt.Sprint(d.gen), "target": d.cfg.Target, "sleeping": d.st.Sleeping}
	if d.st.Sleeping {
		params["zone"] = d.st.Zone
	}
	if err := d.kwin.load(sensorName, sensorJS, params); err != nil {
		log.Printf("sensor: %v", err)
	}
}

func (d *Daemon) handle(ev event) {
	switch ev.kind {
	case "region":
		if ev.gen != fmt.Sprint(d.gen) {
			return
		}
		prev := d.region
		d.region = ev.value
		if !d.st.Sleeping && prev == "target" && ev.value != "target" {
			d.leftAt = time.Now()
		}
		if d.st.Sleeping && ev.value == "wake" {
			if d.cfg.WakeDwellMs <= 0 {
				d.wake("cursor in wake zone")
			} else {
				gen := ev.gen
				time.AfterFunc(time.Duration(d.cfg.WakeDwellMs)*time.Millisecond, func() {
					d.events <- event{kind: "dwell", gen: gen}
				})
			}
		}
	case "dwell":
		if ev.gen == fmt.Sprint(d.gen) && d.st.Sleeping && d.region == "wake" {
			d.wake("cursor stayed in wake zone")
		}
	case "screens":
		if ev.gen == fmt.Sprint(d.gen) {
			d.reconcile()
		}
	case "cmd":
		ev.reply <- d.command(ev.value)
	}
}

// reconcile notices outside changes.
//   - Sleeping, target enabled for real (not the brief flash KScreen shows on
//     resume from suspend): turned on by hand, so restore windows.
//   - Awake, target connected but disabled (KScreen re-applied its saved
//     "disabled" config after resume or login): adopt it as sleeping so the
//     wake zone works again.
func (d *Daemon) reconcile() {
	target := d.cfg.Target
	if d.st.Sleeping {
		target = d.st.Target
	}
	enabled := func() (*KOutput, bool) {
		outs, err := kscreenOutputs()
		if err != nil {
			return nil, false
		}
		o := findOutput(outs, target)
		return o, err == nil
	}
	o, ok := enabled()
	if !ok || o == nil {
		return
	}
	if d.st.Sleeping {
		if !o.Enabled {
			return
		}
		time.Sleep(4 * time.Second)
		if o, ok = enabled(); ok && o != nil && o.Enabled {
			d.wake("target enabled outside mon2sleep")
		}
		return
	}
	if d.cfg.Enabled && o.Connected && !o.Enabled && d.st.Zone != nil && d.st.Target == target {
		d.st.Sleeping = true
		d.st.Since = time.Now()
		d.st.Windows = nil
		saveState(d.st)
		log.Printf("%s is disabled (KScreen restored it); watching the wake zone", target)
		d.reloadSensor()
	}
}

func (d *Daemon) postpone(reason string, after time.Duration) {
	d.retryAt = time.Now().Add(after)
	d.note("not turning off %s: %s", d.cfg.Target, reason)
}

func (d *Daemon) maybeSleep() {
	if !d.cfg.Enabled || d.st.Sleeping || d.region == "target" || d.region == "" {
		return
	}
	if time.Since(d.leftAt) < d.cfg.idle() || time.Now().Before(d.retryAt) {
		return
	}
	if err := d.sleep(false); err != nil {
		d.postpone(err.Error(), time.Minute)
	}
}

// sleep turns the target off. force skips the fullscreen/inhibit checks.
func (d *Daemon) sleep(force bool) error {
	target := d.cfg.Target
	outs, err := kscreenOutputs()
	if err != nil {
		return err
	}
	t := findOutput(outs, target)
	if t == nil || !t.Connected || !t.Enabled {
		return fmt.Errorf("%s is not connected and enabled", target)
	}
	var layout []OutputPos
	for _, o := range outs {
		if o.Connected && o.Enabled {
			layout = append(layout, OutputPos{Name: o.Name, X: o.Pos.X, Y: o.Pos.Y, Priority: o.Priority})
		}
	}
	if len(layout) < 2 {
		return fmt.Errorf("%s is the only enabled output", target)
	}
	if anyDPMSOff() {
		return fmt.Errorf("screens are blanked")
	}
	if !force && d.cfg.RespectInhibit && screenInhibited(d.conn) {
		return fmt.Errorf("screen power saving is inhibited")
	}

	var snap struct {
		Screens []Screen      `json:"screens"`
		Windows []SavedWindow `json:"windows"`
	}
	if err := d.kwin.call(snapshotJS, map[string]any{"target": target}, &snap); err != nil {
		return fmt.Errorf("window snapshot: %w", err)
	}
	if !force && d.cfg.KeepFullscreen {
		for _, w := range snap.Windows {
			if w.Fullscreen && !w.Minimized {
				return fmt.Errorf("fullscreen window %q", w.Class)
			}
		}
	}
	zone, err := wakeZone(snap.Screens, target, d.cfg.WakeZone)
	if err != nil {
		return err
	}
	if err := kscreenApply("output." + target + ".disable"); err != nil {
		return err
	}
	d.st = State{Sleeping: true, Target: target, Since: time.Now(), Layout: layout, Zone: zone, Windows: snap.Windows}
	saveState(d.st)

	// Record where KWin evacuated each window, to detect user moves later.
	if len(snap.Windows) > 0 {
		time.Sleep(2 * time.Second)
		ids := make([]string, len(snap.Windows))
		for i, w := range snap.Windows {
			ids[i] = w.ID
		}
		var where map[string]struct {
			Rect
			Output string `json:"output"`
		}
		if err := d.kwin.call(whereJS, map[string]any{"ids": ids}, &where); err != nil {
			log.Printf("evacuation snapshot: %v", err)
		}
		for i := range d.st.Windows {
			if w, ok := where[d.st.Windows[i].ID]; ok && w.Output != target {
				r := w.Rect
				d.st.Windows[i].Evac = &r
			}
		}
		saveState(d.st)
	}
	log.Printf("turned off %s (%d windows saved, wake zone: %s edge of %s, depth %.0f%%)",
		target, len(d.st.Windows), zone.Side, zone.Neighbor, zone.Depth*100)
	d.lastNote = ""
	d.reloadSensor()
	return nil
}

// wake turns the target back on, restores the layout and the saved windows.
func (d *Daemon) wake(reason string) string {
	st := d.st
	target := st.Target
	if target == "" {
		target = d.cfg.Target
	}
	outs, err := kscreenOutputs()
	if err != nil {
		return err.Error()
	}
	if o := findOutput(outs, target); o == nil || !o.Enabled {
		args := []string{"output." + target + ".enable"}
		for _, p := range st.Layout {
			if findOutput(outs, p.Name) == nil {
				continue
			}
			args = append(args, fmt.Sprintf("output.%s.position.%d,%d", p.Name, p.X, p.Y))
		}
		if err := kscreenApply(args...); err != nil {
			log.Printf("wake: %v", err)
			return err.Error()
		}
		var prio []string
		for _, p := range st.Layout {
			if findOutput(outs, p.Name) != nil && p.Priority > 0 {
				prio = append(prio, fmt.Sprintf("output.%s.priority.%d", p.Name, p.Priority))
			}
		}
		if len(prio) > 0 {
			if err := kscreenApply(prio...); err != nil {
				log.Printf("wake priority: %v", err)
			}
		}
		time.Sleep(1500 * time.Millisecond) // let KWin settle its own window moves
	}
	msg := fmt.Sprintf("turned on %s (%s)", target, reason)
	if len(st.Windows) > 0 {
		var res struct {
			Restored, Closed, Moved, Already int
			Err                              string
		}
		err := d.kwin.call(restoreJS, map[string]any{"target": target, "windows": st.Windows}, &res)
		switch {
		case err != nil:
			msg += "; restore failed: " + err.Error()
		case res.Err != "":
			msg += "; restore failed: " + res.Err
		default:
			msg += fmt.Sprintf("; windows restored %d, closed %d, moved by you %d, already back %d",
				res.Restored, res.Closed, res.Moved, res.Already)
		}
	}
	log.Print(msg)
	// Keep the layout and zone: if KScreen later re-applies "disabled"
	// (resume, login), reconcile adopts that as sleeping with this zone.
	d.st = State{Target: target, Layout: st.Layout, Zone: st.Zone}
	saveState(d.st)
	d.leftAt = time.Now()
	d.retryAt = time.Time{}
	d.lastNote = ""
	d.reloadSensor()
	return msg
}

func (d *Daemon) command(cmd string) string {
	switch cmd {
	case "on":
		d.cfg.Enabled = true
		d.leftAt = time.Now()
		writeJSON(configPath(), d.cfg)
		return "enabled\n" + d.status()
	case "off":
		d.cfg.Enabled = false
		writeJSON(configPath(), d.cfg)
		msg := "disabled"
		if d.st.Sleeping {
			msg += "; " + d.wake("feature turned off")
		}
		return msg
	case "toggle":
		if d.cfg.Enabled {
			return d.command("off")
		}
		return d.command("on")
	case "sleep":
		d.reconcile()
		if d.st.Sleeping {
			return "already off"
		}
		if err := d.sleep(true); err != nil {
			return "cannot turn off: " + err.Error()
		}
		return "turned off " + d.cfg.Target
	case "wake":
		if !d.st.Sleeping {
			return "already on"
		}
		return d.wake("manual")
	case "reload":
		cfg, err := loadConfig()
		if err != nil {
			return "reload failed: " + err.Error()
		}
		if d.st.Sleeping && cfg.Target != d.st.Target {
			d.wake("target changed")
		}
		d.cfg = cfg
		d.reloadSensor()
		return "reloaded\n" + d.status()
	case "status":
		return d.status()
	}
	return "unknown command: " + cmd
}

func (d *Daemon) status() string {
	var b strings.Builder
	fmt.Fprintf(&b, "feature:  %s\n", map[bool]string{true: "on", false: "off"}[d.cfg.Enabled])
	fmt.Fprintf(&b, "target:   %s\n", d.cfg.Target)
	if d.st.Sleeping {
		z := d.st.Zone
		fmt.Fprintf(&b, "monitor:  off since %s (%d windows saved)\n", d.st.Since.Format("15:04:05"), len(d.st.Windows))
		fmt.Fprintf(&b, "wake:     %s %.0f%% of %s, span %.0f–%.0f%%\n", z.Side, z.Depth*100, z.Neighbor, z.From*100, z.To*100)
	} else {
		fmt.Fprintf(&b, "monitor:  on\n")
		switch {
		case !d.cfg.Enabled:
		case d.region == "target":
			fmt.Fprintf(&b, "idle:     cursor is on %s\n", d.cfg.Target)
		default:
			left := d.cfg.idle() - time.Since(d.leftAt)
			if r := time.Until(d.retryAt); r > left {
				left = r
			}
			fmt.Fprintf(&b, "idle:     off in %s (after %s without cursor)\n", left.Round(time.Second), d.cfg.idle())
		}
	}
	region := d.region
	if region == "" {
		region = "unknown (KWin sensor not reporting)"
	}
	fmt.Fprintf(&b, "cursor:   %s\n", region)
	if d.lastNote != "" {
		fmt.Fprintf(&b, "note:     %s\n", d.lastNote)
	}
	return strings.TrimRight(b.String(), "\n")
}

func screenInhibited(conn *dbus.Conn) bool {
	var has bool
	obj := conn.Object("org.kde.Solid.PowerManagement", "/org/kde/Solid/PowerManagement/PolicyAgent")
	// 4 = ChangeScreenSettings (what video players request)
	if err := obj.Call("org.kde.Solid.PowerManagement.PolicyAgent.HasInhibition", 0, uint32(4)).Store(&has); err != nil {
		return false
	}
	return has
}

// wakeZone finds the output that shares the longest edge with the target and
// describes a strip of the given depth on that output along the shared edge.
func wakeZone(screens []Screen, target string, depth float64) (*Zone, error) {
	var t *Screen
	for i := range screens {
		if screens[i].Name == target {
			t = &screens[i]
		}
	}
	if t == nil {
		return nil, fmt.Errorf("KWin does not list %s", target)
	}
	const tol = 2.0
	var best *Zone
	bestLen := 0.0
	var nearest *Screen
	nearestDist := math.Inf(1)
	tcx, tcy := t.X+t.W/2, t.Y+t.H/2
	for i := range screens {
		o := &screens[i]
		if o.Name == target {
			continue
		}
		if dist := math.Hypot(o.X+o.W/2-tcx, o.Y+o.H/2-tcy); dist < nearestDist {
			nearest, nearestDist = o, dist
		}
		// overlap of [a1,a2] and [b1,b2], as a span on o
		span := func(a1, a2, o1, olen float64) (float64, float64, float64) {
			lo, hi := math.Max(a1, o1), math.Min(a2, o1+olen)
			return hi - lo, (lo - o1) / olen, (hi - o1) / olen
		}
		var side string
		var l, from, to float64
		switch {
		case math.Abs(t.Y+t.H-o.Y) <= tol:
			side = "top"
			l, from, to = span(t.X, t.X+t.W, o.X, o.W)
		case math.Abs(o.Y+o.H-t.Y) <= tol:
			side = "bottom"
			l, from, to = span(t.X, t.X+t.W, o.X, o.W)
		case math.Abs(t.X+t.W-o.X) <= tol:
			side = "left"
			l, from, to = span(t.Y, t.Y+t.H, o.Y, o.H)
		case math.Abs(o.X+o.W-t.X) <= tol:
			side = "right"
			l, from, to = span(t.Y, t.Y+t.H, o.Y, o.H)
		}
		if side != "" && l > bestLen {
			best, bestLen = &Zone{Neighbor: o.Name, Side: side, Depth: depth, From: from, To: to}, l
		}
	}
	if best != nil {
		return best, nil
	}
	if nearest == nil {
		return nil, fmt.Errorf("no other output")
	}
	// Not touching: use the full edge facing the target.
	dx, dy := tcx-(nearest.X+nearest.W/2), tcy-(nearest.Y+nearest.H/2)
	side := "top"
	switch {
	case math.Abs(dx) > math.Abs(dy) && dx < 0:
		side = "left"
	case math.Abs(dx) > math.Abs(dy):
		side = "right"
	case dy > 0:
		side = "bottom"
	}
	return &Zone{Neighbor: nearest.Name, Side: side, Depth: depth, From: 0, To: 1}, nil
}
