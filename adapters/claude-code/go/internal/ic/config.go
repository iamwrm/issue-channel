package ic

// Settings shared by both roles, read the way core/config.mjs and core/engine.mjs read them.

import (
	"bufio"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

type AgentID struct{ Tag, ID string }

func (a AgentID) String() string { return a.Tag + ":" + a.ID }

var validID = regexp.MustCompile(`^[A-Za-z0-9_.-]+$`)

func ParseAgent(s string) (AgentID, error) {
	tag, id, ok := strings.Cut(s, ":")
	if !ok || tag != "cc" || !validID.MatchString(id) || id == "." || id == ".." {
		return AgentID{}, errors.New(`agent_id must be "<tag>:<id>" with a tag this harness uses (cc)`)
	}
	return AgentID{tag, id}, nil
}

func EnvAgent() (AgentID, bool) {
	id := os.Getenv("CLAUDE_CODE_SESSION_ID")
	if id == "" || !validID.MatchString(id) || id == "." || id == ".." {
		return AgentID{}, false
	}
	return AgentID{"cc", id}, true
}

func home() string { h, _ := os.UserHomeDir(); return h }

func StateDir() string {
	if d := os.Getenv("ISSUECHAN_STATE_DIR"); d != "" {
		return d
	}
	return filepath.Join(home(), ".local/state/issue-channel")
}

func base(a AgentID) string      { return filepath.Join(StateDir(), a.Tag+"-"+a.ID) }
func SockPath(a AgentID) string  { return base(a) + ".sock" }
func LockPath(a AgentID) string  { return base(a) + ".lock" }
func StatePath(a AgentID) string { return base(a) + ".json" }
func InboxDir(a AgentID) string  { return base(a) + ".inbox" }

// KEY=value lines, as core/config.mjs readEnvFile.
func readEnvFile(p string) map[string]string {
	m := map[string]string{}
	f, err := os.Open(p)
	if err != nil {
		return m
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if k, v, ok := strings.Cut(line, "="); ok {
			m[strings.TrimSpace(k)] = strings.TrimSpace(v)
		}
	}
	return m
}

type ServerConf struct{ URL, Key string }

func LoadServer() ServerConf {
	envFile := os.Getenv("ISSUECHAN_ENV_FILE")
	if envFile == "" {
		envFile = filepath.Join(home(), ".local/share/issue-channel/.env")
	}
	f := readEnvFile(envFile)
	url := os.Getenv("ISSUECHAN_URL")
	if url == "" {
		url = f["ISSUECHAN_URL"]
	}
	if url == "" {
		url = "http://127.0.0.1:8787"
	}
	key := os.Getenv("ISSUECHAN_API_KEY")
	if key == "" {
		key = f["API_KEY"]
	}
	return ServerConf{strings.TrimRight(url, "/"), key}
}

func EnvInt(name string, def int) int {
	if v, err := strconv.Atoi(os.Getenv(name)); err == nil && v > 0 {
		return v
	}
	return def
}

// A node >= 24 for the engine steps. Launchers such as hc don't put nvm's node on PATH, so look in the usual places.
func FindNode() (string, error) {
	var cands []string
	if n := os.Getenv("ISSUECHAN_NODE"); n != "" {
		cands = append(cands, n)
	}
	if p, err := exec.LookPath("node"); err == nil {
		cands = append(cands, p)
	}
	nvm, _ := filepath.Glob(filepath.Join(home(), ".nvm/versions/node/v*/bin/node"))
	sort.Slice(nvm, func(i, j int) bool { return versionOf(nvm[i]) > versionOf(nvm[j]) })
	cands = append(cands, nvm...)
	cands = append(cands, filepath.Join(home(), ".volta/bin/node"), "/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node")
	for _, c := range cands {
		out, err := exec.Command(c, "-p", "process.versions.node.split('.')[0]").Output()
		if err != nil {
			continue
		}
		if m, _ := strconv.Atoi(strings.TrimSpace(string(out))); m >= 24 {
			return c, nil
		}
	}
	return "", fmt.Errorf("no node >= 24 found (PATH, ~/.nvm, Homebrew, /usr/local); set ISSUECHAN_NODE")
}

// "…/v24.22.3/bin/node" -> 24022003, for sorting nvm installs newest first.
func versionOf(p string) int {
	m := regexp.MustCompile(`/v(\d+)\.(\d+)\.(\d+)/`).FindStringSubmatch(p)
	if m == nil {
		return 0
	}
	a, _ := strconv.Atoi(m[1])
	b, _ := strconv.Atoi(m[2])
	c, _ := strconv.Atoi(m[3])
	return a*1000000 + b*1000 + c
}

func StepScript() string {
	if s := os.Getenv("ISSUECHAN_STEP"); s != "" {
		return s
	}
	exe, _ := os.Executable()
	exe, _ = filepath.EvalSymlinks(exe)
	return filepath.Join(filepath.Dir(exe), "..", "..", "step.mjs")
}

// Version of the Claude Code plugin binaries.
const Version = "0.3.0"

func Logf(format string, a ...any) { fmt.Fprintf(os.Stderr, "[issuechan-cc] "+format+"\n", a...) }
