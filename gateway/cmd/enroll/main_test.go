//go:build ts_omit_logtail && ts_omit_peerapiserver

package main

import (
	"os"
	"strings"
	"testing"
)

func TestLocalApprovalPage(t *testing.T) {
	t.Chdir(t.TempDir())
	for _, u := range []string{
		"http://login.tailscale.com/a/example",
		"https://login.tailscale.com.invalid/a/example",
		"https://name@login.tailscale.com/a/example",
		"https://login.tailscale.com/other",
	} {
		if writeLink(u) == nil {
			t.Fatal("unexpected authorization destination allowed")
		}
	}
	const link = "https://login.tailscale.com/a/example?x=1&y=2"
	if err := writeLink(link); err != nil {
		t.Fatal(err)
	}
	if writeLink(link) == nil {
		t.Fatal("existing login page overwritten")
	}
	page, err := os.ReadFile("login.html")
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat("login.html")
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("unsafe login page permissions")
	}
	for _, part := range []string{"rel=noreferrer", "name=referrer content=no-referrer", "x=1&amp;y=2"} {
		if !strings.Contains(string(page), part) {
			t.Fatal("missing referrer policy or escaping")
		}
	}
}
