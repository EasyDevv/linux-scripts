package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/godbus/dbus/v5"
)

const (
	busName    = "local.mon2sleep"
	busPath    = dbus.ObjectPath("/local/mon2sleep")
	busIface   = "local.mon2sleep"
	sensorName = "mon2sleep-sensor"
)

// jsPrelude gives every generated KWin script a report() back to the daemon.
var jsPrelude = fmt.Sprintf(`function report(method) {
  var a = ["%s", "%s", "%s", method];
  for (var i = 1; i < arguments.length; i++) a.push(String(arguments[i]));
  callDBus.apply(null, a);
}
function rect(g) { return {x: g.x, y: g.y, w: g.width, h: g.height}; }
function screens() {
  return workspace.screens.map(function (s) { var r = rect(s.geometry); r.name = s.name; return r; });
}
`, busName, busPath, busIface)

// sensorJS reports cursor region changes. Awake: "target" when the cursor is on
// the target output. Sleeping: "wake" when it is inside the wake strip.
const sensorJS = `
var last = "";
function inZone(p) {
  var z = P.zone; if (!z) return false;
  var n = null;
  workspace.screens.forEach(function (s) { if (s.name === z.neighbor) n = s.geometry; });
  if (!n) return false;
  var along, depth;
  if (z.side === "top" || z.side === "bottom") {
    along = (p.x - n.x) / n.width;
    depth = z.side === "top" ? (p.y - n.y) / n.height : (n.y + n.height - p.y) / n.height;
  } else {
    along = (p.y - n.y) / n.height;
    depth = z.side === "left" ? (p.x - n.x) / n.width : (n.x + n.width - p.x) / n.width;
  }
  return along >= z.from && along <= z.to && depth >= 0 && depth <= z.depth;
}
function classify() {
  var p = workspace.cursorPos;
  if (P.sleeping) return inZone(p) ? "wake" : "other";
  var o = workspace.screenAt(p);
  return o && o.name === P.target ? "target" : "other";
}
function update() {
  var r = classify();
  if (r !== last) { last = r; report("Region", P.gen, r); }
}
workspace.cursorPosChanged.connect(update);
workspace.screensChanged.connect(function () { report("ScreensChanged", P.gen); last = ""; update(); });
update();
`

// snapshotJS lists the target's windows and the screen layout.
const snapshotJS = `
var ws = [];
workspace.windowList().forEach(function (w) {
  if (!(w.normalWindow || w.dialog) || w.deleted || !w.output || w.output.name !== P.target) return;
  var r = rect(w.frameGeometry);
  r.id = String(w.internalId); r.cls = String(w.resourceClass);
  r.max = w.maximizeMode; r.fs = w.fullScreen; r.min = w.minimized;
  ws.push(r);
});
report("Report", P.token, JSON.stringify({screens: screens(), windows: ws}));
`

// whereJS reports the current geometry and output of the given window ids.
const whereJS = `
var res = {};
workspace.windowList().forEach(function (w) {
  var id = String(w.internalId);
  if (P.ids.indexOf(id) < 0) return;
  var r = rect(w.frameGeometry); r.output = w.output ? w.output.name : "";
  res[id] = r;
});
report("Report", P.token, JSON.stringify(res));
`

// restoreJS moves saved windows back to the target unless they were closed,
// are already there, or the user moved them while the target was off.
const restoreJS = `
var TOL = 4;
var res = {restored: 0, closed: 0, moved: 0, already: 0, err: ""};
var out = null;
workspace.screens.forEach(function (s) { if (s.name === P.target) out = s; });
if (!out) {
  res.err = "target output not present in KWin";
} else {
  var byId = {};
  workspace.windowList().forEach(function (w) { byId[String(w.internalId)] = w; });
  P.windows.forEach(function (s) {
    var w = byId[s.id];
    if (!w || w.deleted) { res.closed++; return; }
    if (w.output && w.output.name === P.target) { res.already++; return; }
    var g = w.frameGeometry, e = s.ev;
    if (e && (Math.abs(g.x - e.x) > TOL || Math.abs(g.y - e.y) > TOL ||
              Math.abs(g.width - e.w) > TOL || Math.abs(g.height - e.h) > TOL)) { res.moved++; return; }
    if (s.fs || s.max === 3) {
      workspace.sendClientToScreen(w, out);
      if (!s.fs && w.maximizeMode !== 3) w.setMaximize(true, true);
    } else {
      if (w.maximizeMode !== 0) w.setMaximize(false, false);
      w.frameGeometry = {x: s.x, y: s.y, width: s.w, height: s.h};
      if (s.max) w.setMaximize((s.max & 1) !== 0, (s.max & 2) !== 0);
    }
    res.restored++;
  });
}
report("Report", P.token, JSON.stringify(res));
`

type KWin struct {
	conn    *dbus.Conn
	dir     string
	mu      sync.Mutex
	pending map[string]chan string
}

func newKWin(conn *dbus.Conn) (*KWin, error) {
	dir := filepath.Join(os.Getenv("XDG_RUNTIME_DIR"), "mon2sleep")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	return &KWin{conn: conn, dir: dir, pending: map[string]chan string{}}, nil
}

func (k *KWin) scripting() dbus.BusObject { return k.conn.Object("org.kde.KWin", "/Scripting") }

// load writes a script with params P and runs it under the given plugin name.
func (k *KWin) load(name, body string, params any) error {
	p, err := json.Marshal(params)
	if err != nil {
		return err
	}
	k.unload(name) // also deletes the old file, so write after it
	path := filepath.Join(k.dir, name+".js")
	src := "var P = " + string(p) + ";\n" + jsPrelude + body
	if err := os.WriteFile(path, []byte(src), 0o600); err != nil {
		return err
	}
	var id int32
	if err := k.scripting().Call("org.kde.kwin.Scripting.loadScript", 0, path, name).Store(&id); err != nil {
		return fmt.Errorf("loadScript: %w", err)
	}
	if id < 0 {
		return fmt.Errorf("loadScript %s: KWin returned %d", name, id)
	}
	obj := k.conn.Object("org.kde.KWin", dbus.ObjectPath(fmt.Sprintf("/Scripting/Script%d", id)))
	if err := obj.Call("org.kde.kwin.Script.run", 0).Err; err != nil {
		return fmt.Errorf("run script: %w", err)
	}
	return nil
}

func (k *KWin) unload(name string) {
	k.scripting().Call("org.kde.kwin.Scripting.unloadScript", 0, name)
	os.Remove(filepath.Join(k.dir, name+".js"))
}

// call runs a one-shot script and waits for its Report.
func (k *KWin) call(body string, params map[string]any, out any) error {
	b := make([]byte, 6)
	rand.Read(b)
	token := hex.EncodeToString(b)
	ch := make(chan string, 1)
	k.mu.Lock()
	k.pending[token] = ch
	k.mu.Unlock()
	defer func() {
		k.mu.Lock()
		delete(k.pending, token)
		k.mu.Unlock()
	}()
	name := "mon2sleep-" + token
	params["token"] = token
	if err := k.load(name, body, params); err != nil {
		return err
	}
	defer k.unload(name)
	select {
	case payload := <-ch:
		return json.Unmarshal([]byte(payload), out)
	case <-time.After(5 * time.Second):
		return fmt.Errorf("KWin script timed out")
	}
}

func (k *KWin) deliver(token, payload string) {
	k.mu.Lock()
	ch := k.pending[token]
	k.mu.Unlock()
	if ch != nil {
		select {
		case ch <- payload:
		default:
		}
	}
}
