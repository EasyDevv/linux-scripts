// mon2sleep turns a secondary monitor off when the cursor has not visited it
// for a while, and back on when the cursor approaches its edge on the
// neighbouring monitor. Windows that were on it are moved back.
package main

import (
	"fmt"
	"log"
	"os"
	"os/exec"
	"time"

	"github.com/godbus/dbus/v5"
)

const usage = `usage: mon2sleep <command>

  daemon   run the watcher (normally via systemd: mon2sleep.service)
  on       enable automatic turn-off (starts the service if needed)
  off      disable it and turn the monitor back on
  toggle   on <-> off (for a shortcut)
  sleep    turn the monitor off now
  wake     turn the monitor on now and restore its windows
  status   show state
  reload   re-read ~/.config/mon2sleep/config.json`

func main() {
	if len(os.Args) > 2 {
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(2)
	}
	cmd := "status"
	if len(os.Args) == 2 {
		cmd = os.Args[1]
	}
	if cmd == "daemon" {
		log.SetFlags(0)
		if err := runDaemon(); err != nil {
			log.Fatal(err)
		}
		return
	}
	switch cmd {
	case "on", "off", "toggle", "sleep", "wake", "status", "reload":
	case "-h", "--help", "help":
		fmt.Println(usage)
		return
	default:
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(2)
	}
	out, err := send(cmd)
	if err != nil && (cmd == "on" || cmd == "toggle") {
		// Not running counts as off, so toggle means on.
		if serr := exec.Command("systemctl", "--user", "start", "mon2sleep.service").Run(); serr == nil {
			for i := 0; i < 20 && err != nil; i++ {
				time.Sleep(250 * time.Millisecond)
				out, err = send("on")
			}
		}
	}
	if err != nil {
		if cmd == "status" {
			fmt.Println("daemon:   not running (systemctl --user start mon2sleep)")
			return
		}
		fmt.Fprintln(os.Stderr, "mon2sleep daemon not reachable:", err)
		os.Exit(1)
	}
	fmt.Println(out)
}

func send(cmd string) (string, error) {
	conn, err := dbus.ConnectSessionBus()
	if err != nil {
		return "", err
	}
	defer conn.Close()
	var out string
	err = conn.Object(busName, busPath).Call(busIface+".Command", 0, cmd).Store(&out)
	return out, err
}
