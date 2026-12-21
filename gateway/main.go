//go:build ts_omit_logtail && ts_omit_peerapiserver

// rag-hub exposes the narrow retrieval proxy on a dedicated private node only.
package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"time"

	"reading-assistant/gateway/internal/identity"
	"tailscale.com/client/local"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
)

var errDenied = errors.New("gateway identity or configuration invalid")

type tablet struct {
	Node tailcfg.StableNodeID `json:"node"`
	IP   netip.Addr           `json:"ip"`
}

type policy struct {
	Tablet       *tablet              `json:"tablet,omitempty"`
	Host         string               `json:"host"`
	Self         tailcfg.StableNodeID `json:"self"`
	Address      netip.Addr           `json:"address"`
	Phone        tailcfg.StableNodeID `json:"phone"`
	IP           netip.Addr           `json:"ip"`
	User         tailcfg.UserID       `json:"user"`
	ControlProxy string               `json:"controlProxy,omitempty"`
}

var dns = regexp.MustCompile(`^rag-hub\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.ts\.net$`)
var privateRange = netip.MustParsePrefix("100.64.0.0/10")

func parsePolicy(raw []byte) (policy, error) {
	var p policy
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if d.Decode(&p) != nil || d.Decode(new(any)) != io.EOF || !dns.MatchString(p.Host) || p.Self == "" || p.Phone == "" || p.Phone == p.Self || p.User == 0 || !privateRange.Contains(p.Address) || !privateRange.Contains(p.IP) || p.IP == p.Address {
		return policy{}, errDenied
	}
	if t := p.Tablet; t != nil && (t.Node == "" || t.Node == p.Self || t.Node == p.Phone || !privateRange.Contains(t.IP) || t.IP == p.Address || t.IP == p.IP) {
		return policy{}, errDenied
	}
	if p.ControlProxy != "" {
		addr, e := netip.ParseAddrPort(p.ControlProxy)
		if e != nil || addr.Addr() != netip.MustParseAddr("127.0.0.1") || addr.Port() == 0 {
			return policy{}, errDenied
		}
	}
	return p, nil
}

func readPrivate(name string) ([]byte, error) {
	root, err := identity.Root()
	if err != nil {
		return nil, err
	}
	st, err := os.Lstat(root)
	if err != nil || !identity.Safe(st, true) {
		return nil, errDenied
	}
	file, err := os.OpenFile(filepath.Join(root, name), os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, errDenied
	}
	defer file.Close()
	st, err = file.Stat()
	if err != nil || !identity.Safe(st, false) || st.Size() > 65536 {
		return nil, errDenied
	}
	raw, err := io.ReadAll(io.LimitReader(file, 65537))
	if err != nil || int64(len(raw)) != st.Size() {
		return nil, errDenied
	}
	return raw, nil
}

func (p policy) validNode(st *ipnstate.Status) bool {
	return st != nil && st.BackendState == "Running" && st.Self != nil && st.Self.ID == p.Self && st.Self.UserID == p.User &&
		strings.TrimSuffix(st.Self.DNSName, ".") == p.Host && slices.Contains(st.TailscaleIPs, p.Address) &&
		st.CurrentTailnet != nil && st.CurrentTailnet.MagicDNSEnabled && slices.Contains(st.CertDomains, p.Host)
}

func (p policy) match(peer *tailcfg.Node) bool {
	if peer == nil {
		return false
	}
	return p.matchesAddress(peer, p.IP) || (p.Tablet != nil && p.matchesAddress(peer, p.Tablet.IP))
}
func (p policy) matchesAddress(peer *tailcfg.Node, ip netip.Addr) bool {
	if peer == nil || peer.User != p.User || !slices.Contains(peer.Addresses, netip.PrefixFrom(ip, 32)) {
		return false
	}
	return (ip == p.IP && peer.StableID == p.Phone) || (p.Tablet != nil && ip == p.Tablet.IP && peer.StableID == p.Tablet.Node)
}

// Restrict the raw TCP connection before TLS or HTTP can receive any data.
type restricted struct {
	net.Listener
	allowed func(string) bool
}

func (l restricted) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		if l.allowed(c.RemoteAddr().String()) {
			return c, nil
		}
		c.Close()
	}
}
func (p policy) allows(parent context.Context, c *local.Client, remote string) bool {
	addr, err := netip.ParseAddrPort(remote)
	if err != nil || (addr.Addr() != p.IP && (p.Tablet == nil || addr.Addr() != p.Tablet.IP)) {
		return false
	}
	ctx, cancel := context.WithTimeout(parent, 2*time.Second)
	defer cancel()
	peer, err := c.WhoIs(ctx, remote)
	return err == nil && peer != nil && p.matchesAddress(peer.Node, addr.Addr())
}

func pinnedTransport(pub []byte) (*http.Transport, error) {
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(pub) {
		return nil, errDenied
	}
	return &http.Transport{TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}, DisableCompression: true, MaxConnsPerHost: 4, MaxIdleConnsPerHost: 2, IdleConnTimeout: 30 * time.Second, TLSHandshakeTimeout: 3 * time.Second, MaxResponseHeaderBytes: 16384}, nil
}

func listen(ctx context.Context, c *local.Client, p policy, raw net.Listener, t *http.Transport, cache *certificateCache) error {
	logger := log.New(io.Discard, "", 0)
	handler := newProxy(t, p.Host)
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !p.allows(ctx, c, r.RemoteAddr) {
			w.WriteHeader(403)
			return
		}
		handler.ServeHTTP(w, r)
	}), DisableGeneralOptionsHandler: true, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 8 * time.Second, WriteTimeout: 275 * time.Second, IdleTimeout: 25 * time.Second, MaxHeaderBytes: 16384, ErrorLog: logger}
	secure := tls.NewListener(restricted{raw, func(addr string) bool { return p.allows(ctx, c, addr) }}, &tls.Config{
		MinVersion:     tls.VersionTLS12,
		GetCertificate: cache.handshake,
	})
	finished := make(chan error, 1)
	go func() { finished <- srv.Serve(secure) }()
	defer srv.Close()
	tick := time.NewTicker(30 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-tick.C:
			probe, stop := context.WithTimeout(ctx, 4*time.Second)
			st, err := c.StatusWithoutPeers(probe)
			stop()
			if err != nil || !p.validNode(st) {
				return errDenied
			}
		case <-ctx.Done():
			end, stop := context.WithTimeout(context.Background(), 5*time.Second)
			defer stop()
			return srv.Shutdown(end)
		case err := <-finished:
			return err
		}
	}
}

func run(ctx context.Context, command string) error {
	if command != "serve" && command != "certificate" {
		return errDenied
	}
	b, err := readPrivate("gateway.json")
	if err != nil {
		return err
	}
	p, err := parsePolicy(b)
	if err != nil {
		return err
	}
	// The system's local proxy may be needed for private network registration.
	// Upstream retrieval requests always use the independent pinned transport.
	if p.ControlProxy != "" {
		for _, k := range []string{"HTTPS_PROXY", "HTTP_PROXY"} {
			if err = os.Setenv(k, "http://"+p.ControlProxy); err != nil {
				return err
			}
		}
	}
	s, cleanup, err := identity.Open(false)
	if err != nil {
		return err
	}
	defer cleanup()
	start, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	st, err := s.Up(start)
	if err != nil || !p.validNode(st) {
		return errDenied
	}
	c, err := s.LocalClient()
	if err != nil {
		return err
	}
	if err := identity.Shields(start, c, true); err != nil {
		return err
	}
	fetch := func(probe context.Context) (*tls.Certificate, error) {
		return verifiedCertificate(probe, c, p.Host)
	}
	pair, err := fetch(start)
	if err != nil {
		return err
	}
	if command == "certificate" {
		fmt.Println("Verified HTTPS chain. Valid until", pair.Leaf.NotAfter.UTC().Format(time.RFC3339))
		return nil
	}
	pub, err := readPrivate("loopback.pem")
	if err != nil {
		return err
	}
	transport, err := pinnedTransport(pub)
	if err != nil {
		return err
	}
	defer transport.CloseIdleConnections()
	ln, err := s.Listen("tcp", netip.AddrPortFrom(p.Address, 8443).String())
	if err != nil {
		return err
	}
	defer ln.Close()
	if err := identity.Shields(start, c, false); err != nil {
		return err
	}
	defer func() {
		end, cancel := context.WithTimeout(context.Background(), 4*time.Second)
		defer cancel()
		if identity.Shields(end, c, true) != nil {
			log.Print("gateway stopped without updating local preferences")
		}
	}()
	cache := &certificateCache{host: p.Host}
	cache.current.Store(pair)
	renew, stopRenewal := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		cache.maintain(renew, fetch)
	}()
	defer func() {
		stopRenewal()
		<-done
	}()
	return listen(ctx, c, p, ln, transport, cache)
}
func main() {
	syscall.Umask(0077)
	log.SetOutput(io.Discard)
	home := os.Getenv("HOME")
	os.Clearenv()
	if len(os.Args) != 2 || !filepath.IsAbs(home) || os.Setenv("HOME", home) != nil || os.Setenv("PATH", "/usr/bin:/bin") != nil || os.Setenv("TS_NO_LOGS_NO_SUPPORT", "true") != nil {
		os.Exit(2)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	err := run(ctx, os.Args[1])
	stop()
	if err != nil {
		fmt.Fprintln(os.Stderr, "Gateway unavailable. Check node, certificate and local configuration.")
		os.Exit(1)
	}
}
