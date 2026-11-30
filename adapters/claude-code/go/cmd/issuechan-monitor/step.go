package main

// Engine steps (node step.mjs), the socket requests, and the inbox issue_read reads.

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	. "issuechan-cc/internal/ic"
)

// runStep runs node step.mjs with this session's identity. Notice lines ("issuechan …") go to Claude Code as they
// come, so a backlog's first notice doesn't wait for its last delivery; the rest of stdout is the step's result.
func (m *monitor) runStep(stdin []byte, args ...string) (result []byte, err error) {
	m.mu.Lock()
	a := m.agent
	_, conn := m.keysLocked()
	m.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, m.node, append([]string{m.step}, args...)...)
	// For a key that is there twice, exec uses the last value: these two override what the monitor inherited.
	cmd.Env = append(os.Environ(), "CLAUDE_CODE_SESSION_ID="+a.ID, "ISSUECHAN_CONNECTED="+strings.Join(conn, ","))
	cmd.Stdin = bytes.NewReader(stdin)
	cmd.Stderr = os.Stderr
	out, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	r := bufio.NewReaderSize(out, 64*1024)
	var res bytes.Buffer
	for {
		line, rerr := r.ReadBytes('\n')
		if len(line) > 0 {
			if bytes.HasPrefix(line, []byte("issuechan ")) {
				m.emit(string(bytes.TrimRight(line, "\n")))
			} else {
				res.Write(line)
			}
		}
		if rerr != nil {
			break
		}
	}
	if err := cmd.Wait(); err != nil {
		return res.Bytes(), fmt.Errorf("step %s: %v", strings.Join(args, " "), err)
	}
	return res.Bytes(), nil
}

// keysLocked: the subscription keys and the connected ones, sorted (empty, not nil). The caller holds m.mu.
func (m *monitor) keysLocked() (subs, conn []string) {
	subs, conn = []string{}, []string{}
	for k := range m.subs {
		subs = append(subs, k)
	}
	for k, v := range m.connected {
		if v {
			conn = append(conn, k)
		}
	}
	sort.Strings(subs)
	sort.Strings(conn)
	return subs, conn
}

func (m *monitor) sync(s subState) (*int64, error) {
	m.engineMu.Lock()
	defer m.engineMu.Unlock()
	res, err := m.runStep(nil, "sync", s.Repo, s.Issue.String())
	if err != nil {
		return nil, err
	}
	var r struct{ Cursor *int64 }
	if err := json.Unmarshal(res, &r); err != nil {
		return nil, fmt.Errorf("step sync: no result")
	}
	return r.Cursor, nil
}

func (m *monitor) handle(req Request) (any, error) {
	switch req.Op {
	case "status": // owner_pid: run.sh, the process Claude Code started
		m.mu.Lock()
		defer m.mu.Unlock()
		subs, conn := m.keysLocked()
		return map[string]any{"agent": m.agent.String(), "pid": os.Getpid(), "owner_pid": os.Getppid(), "subscriptions": subs, "connected": conn}, nil
	case "read":
		return m.readInbox(req.Seq)
	case "call":
		m.engineMu.Lock()
		args := req.Args
		if len(args) == 0 {
			args = []byte("{}")
		}
		res, err := m.runStep(args, "call", req.Name)
		m.engineMu.Unlock()
		m.reconcile()
		if err != nil && len(bytes.TrimSpace(res)) == 0 {
			return nil, err
		}
		return json.RawMessage(bytes.TrimSpace(res)), nil
	case "rebind":
		return m.rebind(req.AgentID)
	}
	return nil, fmt.Errorf("unknown op %s", req.Op)
}

// readInbox returns the full deliveries not read yet (or only seq), oldest first. Their files are removed only once
// the reply is written (AfterReply); until then they are held back from other reads, and put back if the write fails.
func (m *monitor) readInbox(seq string) (any, error) {
	m.mu.Lock()
	dir := InboxDir(m.agent)
	m.mu.Unlock()
	ents, err := os.ReadDir(dir)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	var seqs []int64
	for _, e := range ents {
		n, ok := strings.CutSuffix(e.Name(), ".json")
		if v, err := strconv.ParseInt(n, 10, 64); ok && err == nil {
			if want, err := strconv.ParseInt(seq, 10, 64); seq == "" || (err == nil && want == v) {
				seqs = append(seqs, v)
			}
		}
	}
	sort.Slice(seqs, func(i, j int) bool { return seqs[i] < seqs[j] })
	out, paths := []json.RawMessage{}, []string{}
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, v := range seqs {
		p := filepath.Join(dir, strconv.FormatInt(v, 10)+".json")
		if m.reading[p] {
			continue
		}
		b, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		m.reading[p] = true
		out, paths = append(out, b), append(paths, p)
	}
	return AfterReply{Value: out, Done: func(sent bool) {
		m.mu.Lock()
		defer m.mu.Unlock()
		for _, p := range paths {
			if sent {
				os.Remove(p)
			}
			delete(m.reading, p)
		}
	}}, nil
}
