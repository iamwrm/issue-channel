package ic

// The socket protocol of monitor-proto.mjs: one JSON Request line, one JSON Response line, per connection.

import (
	"bufio"
	"encoding/json"
	"errors"
	"net"
	"time"
)

type Request struct {
	Op      string          `json:"op"`
	Name    string          `json:"name,omitempty"`
	Args    json.RawMessage `json:"args,omitempty"`
	Seq     string          `json:"seq,omitempty"`
	AgentID string          `json:"agent_id,omitempty"`
}

type Response struct {
	OK     bool            `json:"ok"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  string          `json:"error,omitempty"`
}

func Ask(sock string, req Request, timeout time.Duration) (json.RawMessage, error) {
	c, err := net.DialTimeout("unix", sock, 2*time.Second)
	if err != nil {
		return nil, err
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(timeout))
	b, _ := json.Marshal(req)
	if _, err := c.Write(append(b, '\n')); err != nil {
		return nil, err
	}
	line, err := bufio.NewReader(c).ReadBytes('\n')
	if err != nil {
		return nil, err
	}
	var res Response
	if err := json.Unmarshal(line, &res); err != nil {
		return nil, err
	}
	if !res.OK {
		return nil, errors.New(res.Error)
	}
	return res.Result, nil
}

func Alive(sock string) bool {
	_, err := Ask(sock, Request{Op: "status"}, 2*time.Second)
	return err == nil
}

func Serve(l net.Listener, handle func(Request) (any, error)) {
	for {
		c, err := l.Accept()
		if err != nil {
			return
		}
		go func() {
			defer c.Close()
			line, err := bufio.NewReader(c).ReadBytes('\n')
			if err != nil {
				return
			}
			var req Request
			var res Response
			if err := json.Unmarshal(line, &req); err != nil {
				res = Response{Error: err.Error()}
			} else if v, err := handle(req); err != nil {
				res = Response{Error: err.Error()}
			} else {
				b, _ := json.Marshal(v)
				res = Response{OK: true, Result: b}
			}
			b, _ := json.Marshal(res)
			c.Write(append(b, '\n'))
		}()
	}
}
