//go:build ts_omit_logtail && ts_omit_peerapiserver

package main

import (
	"net/netip"
	"os"
	"path/filepath"
	"reading-assistant/gateway/internal/identity"
	"strings"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"testing"
)

const samplePolicy = `{"host":"rag-hub.tail-test.ts.net","self":"testNode","address":"100.64.1.1","phone":"testPhone","ip":"100.64.1.2","user":123,"controlProxy":"127.0.0.1:7897"}`

func TestPolicy(t *testing.T) {
	p, err := parsePolicy([]byte(samplePolicy))
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{
		samplePolicy + "{}",
		strings.Replace(samplePolicy, "rag-hub.", "other.", 1),
		strings.Replace(samplePolicy, "100.64.1.2", "100.64.1.1", 1),
		strings.Replace(samplePolicy, "100.64.1.2", "192.168.0.2", 1),
		strings.Replace(samplePolicy, "testPhone", "testNode", 1),
		strings.Replace(samplePolicy, "127.0.0.1", "192.168.1.1", 1),
		strings.Replace(samplePolicy, "controlProxy", "other", 1),
	} {
		if _, err := parsePolicy([]byte(bad)); err == nil {
			t.Error("unexpected acceptance")
		}
	}
	peer := &tailcfg.Node{StableID: p.Phone, User: p.User, Addresses: []netip.Prefix{netip.PrefixFrom(p.IP, 32)}}
	if !p.match(peer) || p.match(nil) {
		t.Fatal("identity")
	}
	peer.User++
	if p.match(peer) {
		t.Fatal("different account")
	}
	peer.User = p.User
	peer.StableID = "newPhone"
	if p.match(peer) {
		t.Fatal("reused IP")
	}
	peer.StableID = p.Phone
	peer.Addresses = []netip.Prefix{netip.MustParsePrefix("100.64.0.0/10")}
	if p.match(peer) {
		t.Fatal("subnet instead of device address")
	}
	st := &ipnstate.Status{BackendState: "Running", Self: &ipnstate.PeerStatus{ID: p.Self, UserID: p.User, DNSName: p.Host + "."}, CurrentTailnet: &ipnstate.TailnetStatus{MagicDNSEnabled: true}, TailscaleIPs: []netip.Addr{p.Address}, CertDomains: []string{p.Host}}
	if !p.validNode(st) {
		t.Fatal("expected authorized node")
	}
	st.Self.ID = "new"
	if p.validNode(st) {
		t.Fatal("reused node name")
	}
	st.Self.ID = p.Self
	st.CertDomains = nil
	if p.validNode(st) {
		t.Fatal("no eligible certificate")
	}
	if _, err := pinnedTransport([]byte("not a certificate")); err == nil {
		t.Fatal("bad trust anchor")
	}
}
func TestPrivateFile(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	root, _ := identity.Root()
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	if _, _, err := identity.Open(false); err == nil {
		t.Fatal("implicit enrollment")
	}
	p := filepath.Join(root, "private.json")
	if err := os.WriteFile(p, []byte(samplePolicy), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := readPrivate("private.json"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(p, filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	if _, err := readPrivate("link"); err == nil {
		t.Fatal("symlink")
	}
	if err := os.Chmod(p, 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := readPrivate("private.json"); err == nil {
		t.Fatal("public file")
	}
}

func TestPersonalTablet(t *testing.T) {
	raw := strings.TrimSuffix(samplePolicy, "}") + `,"tablet":{"node":"testTablet","ip":"100.64.1.3"}}`
	p, err := parsePolicy([]byte(raw))
	if err != nil {
		t.Fatal(err)
	}
	peer := &tailcfg.Node{StableID: p.Tablet.Node, User: p.User, Addresses: []netip.Prefix{netip.PrefixFrom(p.Tablet.IP, 32), netip.PrefixFrom(p.IP, 32)}}
	if !p.match(peer) || p.matchesAddress(peer, p.IP) {
		t.Fatal("unbound tablet")
	}
	peer.User++
	if p.match(peer) {
		t.Fatal("other account")
	}
	for _, invalid := range []string{strings.Replace(raw, "testTablet", "testPhone", 1), strings.Replace(raw, "100.64.1.3", "100.64.1.2", 1), strings.Replace(raw, "100.64.1.3", "192.168.1.1", 1)} {
		if _, e := parsePolicy([]byte(invalid)); e == nil {
			t.Fatal("invalid tablet")
		}
	}
}
