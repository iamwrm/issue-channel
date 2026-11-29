package ic

import (
	"os"
	"path/filepath"
	"testing"
)

func TestParseAgent(t *testing.T) {
	if a, err := ParseAgent("cc:abc-1_2.3"); err != nil || a.String() != "cc:abc-1_2.3" {
		t.Fatalf("got %v %v", a, err)
	}
	for _, bad := range []string{"", "cc", "cc:", "codex:x", "cc:../x", "cc:..", "cc:a/b"} {
		if _, err := ParseAgent(bad); err == nil {
			t.Errorf("%q: want an error", bad)
		}
	}
}

func TestVersionOfSortsNvmInstalls(t *testing.T) {
	if !(versionOf("/h/.nvm/versions/node/v24.10.0/bin/node") > versionOf("/h/.nvm/versions/node/v24.9.9/bin/node")) {
		t.Fatal("v24.10.0 must sort after v24.9.9")
	}
	if versionOf("/usr/bin/node") != 0 {
		t.Fatal("no version in the path")
	}
}

func TestReadEnvFileAndLoadServer(t *testing.T) {
	dir := t.TempDir()
	f := filepath.Join(dir, ".env")
	os.WriteFile(f, []byte("# c\nAPI_KEY = k1\nISSUECHAN_URL=https://x.example/\n\nbad line\n"), 0o600)
	t.Setenv("ISSUECHAN_ENV_FILE", f)
	t.Setenv("ISSUECHAN_URL", "")
	t.Setenv("ISSUECHAN_API_KEY", "")
	if s := LoadServer(); s.URL != "https://x.example" || s.Key != "k1" {
		t.Fatalf("got %+v", s)
	}
	t.Setenv("ISSUECHAN_API_KEY", "env")
	if s := LoadServer(); s.Key != "env" {
		t.Fatalf("the environment wins: got %+v", s)
	}
}

func TestPathsAreNamedAfterTheAgent(t *testing.T) {
	t.Setenv("ISSUECHAN_STATE_DIR", "/s")
	a := AgentID{"cc", "id1"}
	for got, want := range map[string]string{SockPath(a): "/s/cc-id1.sock", LockPath(a): "/s/cc-id1.lock", StatePath(a): "/s/cc-id1.json", InboxDir(a): "/s/cc-id1.inbox"} {
		if got != want {
			t.Errorf("got %s, want %s", got, want)
		}
	}
}
