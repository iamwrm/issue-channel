package main

// One owner per session id: the lock file, the socket, the state file the engine steps write, and rebind.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"

	. "issuechan-cc/internal/ic"
)

type subState struct {
	Repo    string      `json:"repo"`
	Issue   json.Number `json:"issue"`
	Mode    string      `json:"mode,omitempty"`
	Flushed int64       `json:"flushed"`
}

type stateFile struct {
	Session string              `json:"session"`
	Subs    map[string]subState `json:"subs"`
}

// One owner per session id: an exclusive lock file holding the owner's pid. A lock whose pid is gone is stale.
func tryLock(a AgentID) (bool, error) {
	for range 3 {
		f, err := os.OpenFile(LockPath(a), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err == nil {
			fmt.Fprint(f, os.Getpid())
			f.Close()
			return true, nil
		}
		if !errors.Is(err, os.ErrExist) {
			return false, err
		}
		b, _ := os.ReadFile(LockPath(a))
		pid, _ := strconv.Atoi(strings.TrimSpace(string(b)))
		if pid == os.Getpid() {
			return true, nil
		}
		if pid > 0 {
			if err := syscall.Kill(pid, 0); err == nil || errors.Is(err, syscall.EPERM) {
				return false, nil
			}
		}
		os.Remove(LockPath(a)) // stale: take it on the next try
	}
	return false, nil
}

func unlock(a AgentID) {
	b, _ := os.ReadFile(LockPath(a))
	if pid, _ := strconv.Atoi(strings.TrimSpace(string(b))); pid == os.Getpid() {
		os.Remove(LockPath(a))
	}
}

// own takes the lock, serves the socket and starts a poller per saved subscription (which also delivers the backlog).
func (m *monitor) own(a AgentID) error {
	if err := os.MkdirAll(StateDir(), 0o700); err != nil {
		return err
	}
	retry := time.Duration(EnvInt("ISSUECHAN_MONITOR_RETRY_MS", 10000)) * time.Millisecond
	for {
		ok, err := tryLock(a)
		if err != nil {
			return err
		}
		if ok {
			break
		}
		Logf("%s has another live owner; retrying in %s", a, retry)
		time.Sleep(retry)
	}
	os.Remove(SockPath(a))
	l, err := net.Listen("unix", SockPath(a))
	if err != nil {
		unlock(a)
		return err
	}
	os.Chmod(SockPath(a), 0o600)
	m.mu.Lock()
	m.agent, m.listener = a, l
	m.mu.Unlock()
	go Serve(l, m.handle)
	m.reconcile()
	ctx, cancel := context.WithCancel(context.Background())
	m.mu.Lock()
	m.stopHB = cancel
	m.mu.Unlock()
	go m.heartbeat(ctx)
	Logf("owning %s (%d subscription(s)) on %s", a, len(m.keys()), SockPath(a))
	return nil
}

func (m *monitor) release(a AgentID) {
	m.mu.Lock()
	for k, cancel := range m.pollers {
		cancel()
		delete(m.pollers, k)
	}
	m.connected = map[string]bool{}
	if m.stopHB != nil {
		m.stopHB()
	}
	if m.listener != nil {
		m.listener.Close()
		m.listener = nil
	}
	m.mu.Unlock()
	os.Remove(SockPath(a))
	unlock(a)
}

func (m *monitor) loadState() stateFile {
	st := stateFile{Subs: map[string]subState{}}
	b, err := os.ReadFile(StatePath(m.agent))
	if err == nil {
		d := json.NewDecoder(bytes.NewReader(b))
		d.UseNumber()
		if err := d.Decode(&st); err != nil {
			Logf("state %s: %v", StatePath(m.agent), err)
		}
	}
	if st.Session == "" {
		st.Session = os.Getenv("ISSUECHAN_SESSION")
	}
	if st.Session == "" {
		st.Session = "default"
	}
	if st.Subs == nil {
		st.Subs = map[string]subState{}
	}
	return st
}

// reconcile re-reads the state file (the engine steps change it) and starts or stops pollers to match.
func (m *monitor) reconcile() {
	m.mu.Lock()
	defer m.mu.Unlock()
	st := m.loadState()
	m.session, m.subs = st.Session, st.Subs
	for k, s := range st.Subs {
		if _, ok := m.pollers[k]; !ok {
			ctx, cancel := context.WithCancel(context.Background())
			m.pollers[k] = cancel
			go m.poll(ctx, k, s)
		}
	}
	for k, cancel := range m.pollers {
		if _, ok := st.Subs[k]; !ok {
			cancel()
			delete(m.pollers, k)
			delete(m.connected, k)
		}
	}
}

func (m *monitor) keys() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	ks := make([]string, 0, len(m.subs))
	for k := range m.subs {
		ks = append(ks, k)
	}
	sort.Strings(ks)
	return ks
}

func (m *monitor) rebind(id string) (any, error) {
	a, err := ParseAgent(id)
	if err != nil {
		return nil, err
	}
	m.mu.Lock()
	from := m.agent
	had := len(m.subs)
	m.mu.Unlock()
	if a == from {
		return map[string]any{"from": from.String(), "to": a.String(), "had": had, "same": true}, nil
	}
	if Alive(SockPath(a)) {
		return nil, fmt.Errorf("another live session already owns %s; close it first", a)
	}
	if ok, err := tryLock(a); err != nil || !ok {
		return nil, fmt.Errorf("another live session already owns %s; close it first", a)
	}
	unlock(a) // taken again by own() after the switch; this only checked that nobody else holds it
	// Answer first, then switch: this Request came in on the socket that is about to close.
	go func() {
		time.Sleep(50 * time.Millisecond)
		m.engineMu.Lock()
		defer m.engineMu.Unlock()
		m.unregisterAll(2 * time.Second)
		m.release(from)
		m.mu.Lock()
		m.agent, m.subs = a, nil
		m.mu.Unlock()
		Logf("rebound from %s to %s", from, a)
		if err := m.own(a); err != nil {
			Logf("rebind: %v", err)
		}
	}()
	return map[string]any{"from": from.String(), "to": a.String(), "had": had}, nil
}
