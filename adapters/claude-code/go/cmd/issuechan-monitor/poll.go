package main

// The issue-channel server: one long poll per subscription, and this session's registrations.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sync"
	"time"

	. "issuechan-cc/internal/ic"
)

// setListen records what a subscription's poller is doing; issue_subscribe and issue_subscriptions report it.
func (m *monitor) setListen(k, state string) {
	m.mu.Lock()
	if _, ok := m.pollers[k]; ok {
		m.listen[k] = state
	}
	m.mu.Unlock()
}

func (m *monitor) api(ctx context.Context, method, path string, body any, timeout time.Duration) (map[string]json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, m.srv.URL+path, rd)
	if err != nil {
		return nil, err
	}
	req.Header.Set("authorization", "Bearer "+m.srv.Key)
	req.Header.Set("content-type", "application/json")
	res, err := m.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	var out map[string]json.RawMessage
	json.NewDecoder(res.Body).Decode(&out)
	if res.StatusCode/100 != 2 {
		return nil, fmt.Errorf("%s %s -> %d %s", method, path, res.StatusCode, out["error"])
	}
	return out, nil
}

// poll long-polls one subscription. It only watches: when events arrive it runs an engine step, which reads them
// from the last delivery on, delivers and saves; the step reports where the next poll starts. The first query (and the
// first after a failure) doesn't wait, so "listening" is known at once rather than after a whole empty long poll.
func (m *monitor) poll(ctx context.Context, key string, s subState) {
	seen := s.Flushed
	timeout := EnvInt("ISSUECHAN_POLL_TIMEOUT_S", 50)
	backoff := time.Second
	wait := 0
	fail := func(err error) bool {
		wait = 0
		m.setListen(key, fmt.Sprintf("retrying (%v), next try in %s", err, backoff))
		Logf("poll %s: %v; retry in %s", key, err, backoff)
		select {
		case <-ctx.Done():
			return false
		case <-time.After(backoff):
		}
		backoff = min(backoff*2, 30*time.Second)
		return true
	}
	for ctx.Err() == nil {
		out, err := m.api(ctx, "POST", "/api/events/query", map[string]any{
			"since": seen, "timeout": wait, "limit": 1,
			"filter": map[string]any{"repo": s.Repo, "issue": s.Issue, "event": []string{"issue_comment", "issues"}},
		}, time.Duration(timeout+30)*time.Second)
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			if !fail(err) {
				return
			}
			continue
		}
		var events []struct{ Seq int64 }
		var next int64
		json.Unmarshal(out["events"], &events)
		json.Unmarshal(out["next"], &next)
		m.setListen(key, "listening")
		wait = timeout
		if len(events) == 0 {
			seen = max(seen, next)
			backoff = time.Second
			continue
		}
		cur, err := m.sync(s)
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			if !fail(err) {
				return
			}
			continue
		}
		if cur == nil { // unsubscribed meanwhile
			return
		}
		seen = max(seen, *cur)
		backoff = time.Second
	}
}

// heartbeat keeps this session's registrations fresh: the server lists only recently refreshed subscriptions.
func (m *monitor) heartbeat(ctx context.Context) {
	every := time.Duration(EnvInt("ISSUECHAN_HEARTBEAT_MS", 300000)) * time.Millisecond
	for {
		m.mu.Lock()
		session, subs := m.session, m.subs
		m.mu.Unlock()
		for _, s := range subs {
			if _, err := m.api(ctx, "PUT", "/api/subscriptions", map[string]any{"repo": s.Repo, "issue": s.Issue, "session": session}, 30*time.Second); err != nil && ctx.Err() == nil {
				Logf("register %s#%s: %v", s.Repo, s.Issue, err)
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(every):
		}
	}
}

func (m *monitor) unregisterAll(timeout time.Duration) {
	m.mu.Lock()
	session, subs := m.session, m.subs
	m.mu.Unlock()
	var wg sync.WaitGroup
	for _, s := range subs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			m.api(context.Background(), "DELETE", "/api/subscriptions", map[string]any{"repo": s.Repo, "issue": s.Issue, "session": session}, timeout)
		}()
	}
	wg.Wait()
}
