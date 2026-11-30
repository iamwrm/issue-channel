// issuechan-monitor is the issue-channel plugin's monitor for Claude Code (started by run.sh, which restarts it if it
// crashes). It long-polls the issue-channel server, keeps this session's registrations fresh, runs one node engine
// step (../../step.mjs) per event batch and per tool call, prints the notices Claude Code turns into monitor events,
// and serves the socket the MCP server (../issuechan-mcp) forwards tool calls to.
//
//	main.go   process lifecycle and output
//	owner.go  one owner per session id: lock, socket, state file, rebind
//	poll.go   the server: long polls, registrations
//	step.go   engine steps (node step.mjs), socket requests, the inbox
package main

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	. "issuechan-cc/internal/ic"
)

type monitor struct {
	mu        sync.Mutex // agent, session, subs, pollers, listen, reading
	agent     AgentID
	session   string
	subs      map[string]subState
	pollers   map[string]context.CancelFunc
	listen    map[string]string // per subscription: "starting", "listening" or "retrying (…), next try in …"
	reading   map[string]bool // inbox files an issue_read is replying with
	listener  net.Listener
	stopHB    context.CancelFunc

	engineMu sync.Mutex // one engine step at a time: steps read and write the state file
	outMu    sync.Mutex
	srv      ServerConf
	node     string
	step     string
	http     *http.Client
}

// issuechan-monitor is the plugin monitor: it long-polls the issue-channel server, keeps this session's
// registrations fresh, runs one node engine step (../../step.mjs) per event batch and per tool call, prints the
// notices for Claude Code and serves the socket the MCP server forwards tool calls to. run.sh restarts it on a crash.
func main() { os.Exit(runWorker()) }

func runWorker() int {
	a, ok := EnvAgent()
	if !ok {
		Logf("no CLAUDE_CODE_SESSION_ID: not a Claude Code session, or one too old for plugin monitors")
		return 0
	}
	node, err := FindNode()
	if err != nil {
		// A notice line, so the session sees why nothing arrives; exit 0 so it isn't restarted in a loop.
		fmt.Println("issuechan: " + err.Error() + ", and restart Claude Code")
		Logf("%v", err)
		return 0
	}
	if len(SockPath(a)) > 100 { // sun_path holds 104–108 bytes
		fmt.Println("issuechan: the state directory path is too long for a unix socket (" + SockPath(a) + "); set ISSUECHAN_STATE_DIR to a shorter one")
		return 0
	}
	m := &monitor{agent: a, srv: LoadServer(), node: node, step: StepScript(), http: &http.Client{},
		pollers: map[string]context.CancelFunc{}, listen: map[string]string{}, reading: map[string]bool{}}
	sigs := make(chan os.Signal, 1)
	signal.Notify(sigs, syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP)
	signal.Notify(make(chan os.Signal, 1), syscall.SIGPIPE) // a closed stdout becomes a write error, handled below
	parent := os.Getppid()
	go func() {
		for range time.Tick(5 * time.Second) {
			if os.Getppid() != parent {
				sigs <- syscall.SIGTERM
				return
			}
		}
	}()
	if err := m.own(a); err != nil {
		Logf("%v", err)
		return 1
	}
	<-sigs
	m.shutdown()
	return 0
}

// emit prints one notice line for Claude Code. A closed stdout means the session is gone.
func (m *monitor) emit(line string) {
	m.outMu.Lock()
	defer m.outMu.Unlock()
	if _, err := os.Stdout.WriteString(line + "\n"); err != nil {
		Logf("stdout closed (%v); exiting", err)
		m.shutdown()
		os.Exit(0)
	}
}

func (m *monitor) shutdown() {
	m.mu.Lock()
	a := m.agent
	m.mu.Unlock()
	m.unregisterAll(500 * time.Millisecond)
	m.release(a)
}
