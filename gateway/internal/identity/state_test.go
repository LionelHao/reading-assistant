package identity

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
)

// Exercise directory ownership and lock lifetime without starting tsnet.
func TestStateLockAndReopen(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	root, err := Root()
	if err != nil {
		t.Fatal(err)
	}
	if err = os.MkdirAll(filepath.Dir(root), 0700); err != nil {
		t.Fatal(err)
	}
	if _, _, err = Open(false); err == nil {
		t.Fatal("service created an unregistered identity")
	}
	server, release, err := Open(true)
	if err != nil {
		t.Fatal(err)
	}
	release = sync.OnceFunc(release)
	defer release()
	if server.Hostname != Name || server.Dir != filepath.Join(root, "network") {
		t.Fatal("unexpected node or storage")
	}
	state := filepath.Join(server.Dir, "tailscaled.state")
	if err = os.WriteFile(state, []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err = Open(false); err == nil {
		t.Fatal("concurrent use of node state")
	}
	release()
	_, closeNode, err := Open(false)
	if err != nil {
		t.Fatal(err)
	}
	closeNode()
	if err = os.Chmod(state, 0644); err != nil {
		t.Fatal(err)
	}
	if _, _, err = Open(false); err == nil {
		t.Fatal("readable node state accepted")
	}
	if err = os.Chmod(state, 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Link(state, filepath.Join(root, "alias")); err != nil {
		t.Fatal(err)
	}
	if _, _, err = Open(false); err == nil {
		t.Fatal("shared node state accepted")
	}
}
