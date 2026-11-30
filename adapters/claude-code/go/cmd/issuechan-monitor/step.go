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
	listen, _ := json.Marshal(m.listen)
	m.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, m.node, append([]string{m.step}, args...)...)
	// For a key that is there twice, exec uses the last value: these two override what the monitor inherited.
	cmd.Env = append(os.Environ(), "CLAUDE_CODE_SESSION_ID="+a.ID, "ISSUECHAN_LISTENERS="+string(listen))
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

// keysLocked: the subscription keys and the listening ones, sorted (empty, not nil). The caller holds m.mu.
func (m *monitor) keysLocked() (subs, conn []string) {
	subs, conn = []string{}, []string{}
	for k := range m.subs {
		subs = append(subs, k)
	}
	for k, v := range m.listen {
		if v == "listening" {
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
		return map[string]any{"agent": m.agent.String(), "pid": os.Getpid(), "owner_pid": os.Getppid(), "subscriptions": subs, "connected": conn, "listeners": m.listen}, nil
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
		res = bytes.TrimSpace(res)
		if req.Name == "issue_subscribe" {
			res = m.settleSubscribe(args, res)
		}
		return json.RawMessage(res), nil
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

// settleSubscribe: the step wrote its result before this monitor started the new poller, so it says
// "listener=starting". Wait briefly for the poller's first (non-waiting) query and report how it went instead.
func (m *monitor) settleSubscribe(args, res []byte) []byte {
	var a struct {
		Repo  string
		Issue json.Number
	}
	var whole map[string]json.RawMessage
	var content []map[string]any
	if json.Unmarshal(args, &a) != nil || json.Unmarshal(res, &whole) != nil || json.Unmarshal(whole["content"], &content) != nil || len(content) == 0 {
		return res
	}
	text, _ := content[0]["text"].(string)
	if !strings.Contains(text, "listener=starting") {
		return res
	}
	key, state := a.Repo+"#"+a.Issue.String(), ""
	end := time.Now().Add(time.Duration(EnvInt("ISSUECHAN_SUBSCRIBE_WAIT_MS", 3000)) * time.Millisecond)
	for {
		m.mu.Lock()
		state = m.listen[key]
		m.mu.Unlock()
		if state != "starting" || time.Now().After(end) {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if state == "" || state == "starting" {
		return res
	}
	content[0]["text"] = strings.Replace(text, "listener=starting", "listener="+state, 1)
	whole["content"], _ = json.Marshal(content)
	if out, err := json.Marshal(whole); err == nil {
		return out
	}
	return res
}
