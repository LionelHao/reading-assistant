//go:build ts_omit_logtail && ts_omit_peerapiserver

// The interactive enrollment tool is never installed as a LaunchAgent.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"log"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"reading-assistant/gateway/internal/identity"
)

func writeLink(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || (u.Host != "login.tailscale.com" && u.Host != "controlplane.tailscale.com") || u.User != nil || !strings.HasPrefix(u.Path, "/a/") {
		return identity.ErrState
	}
	f, err := os.OpenFile("login.html", os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	_, err = fmt.Fprintf(f, `<!doctype html><html lang="zh"><meta charset=utf-8><meta name=referrer content=no-referrer><title>检索节点注册</title><body style="font:20px system-ui;margin:12%% auto;max-width:650px"><h2>注册专用节点 rag-hub</h2><p>请使用 iPhone 所在的私网。核对名称后批准。此步骤不会启用证书或开放检索端口。</p><a rel=noreferrer href="%s">前往 Tailscale 核对节点</a></body></html>`, html.EscapeString(u.String()))
	closeErr := f.Close()
	if err != nil {
		return err
	}
	return closeErr
}
func run(ctx context.Context) error {
	s, closeNode, err := identity.Open(true)
	if err != nil {
		return err
	}
	defer closeNode()
	c, err := s.LocalClient()
	if err != nil {
		return err
	}
	linked := false
	last := ""
	for {
		st, err := c.Status(ctx)
		if err != nil {
			return err
		}
		if st.BackendState != last {
			switch st.BackendState {
			case "NoState", "NeedsLogin", "NeedsMachineAuth", "Starting", "Stopped", "Running":
				fmt.Println("state", st.BackendState)
			}
			last = st.BackendState
		}
		if st.BackendState == "Running" {
			break
		}
		if st.AuthURL != "" && !linked {
			if err := writeLink(st.AuthURL); err != nil {
				return err
			}
			linked = true
			fmt.Println("login ready")
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Second):
		}
	}
	st, err := s.Up(ctx)
	if err != nil || st.Self == nil || st.Self.ID == "" || st.Self.HostName != identity.Name {
		return identity.ErrState
	}
	if err := identity.Shields(ctx, c, true); err != nil {
		return err
	}
	f, err := os.OpenFile("node.json", os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer f.Close()
	err = json.NewEncoder(f).Encode(map[string]any{"self": st.Self.ID, "ips": st.TailscaleIPs, "user": st.Self.UserID, "host": strings.TrimSuffix(st.Self.DNSName, "."), "certAvailable": len(st.CertDomains) > 0})
	if err == nil {
		fmt.Println("registered; shields on, no listener")
	}
	return err
}
func main() {
	syscall.Umask(0077)
	log.SetOutput(io.Discard)
	stop, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	ctx, end := context.WithTimeout(stop, 25*time.Minute)
	defer end()
	if err := run(ctx); err != nil {
		fmt.Fprintln(os.Stderr, "enrollment stopped; check local state")
		os.Exit(1)
	}
}
