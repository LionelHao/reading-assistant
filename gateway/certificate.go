//go:build ts_omit_logtail && ts_omit_peerapiserver

package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"sync/atomic"
	"time"

	"tailscale.com/client/local"
)

// SNI never chooses what to issue. Only the hostname pinned in the approved
// policy is passed to the node's certificate store.
func verifiedCertificate(ctx context.Context, c *local.Client, host string) (*tls.Certificate, error) {
	chain, key, err := c.CertPair(ctx, host)
	if err != nil {
		return nil, err
	}
	pair, err := tls.X509KeyPair(chain, key)
	if err != nil || pair.Leaf == nil {
		return nil, errDenied
	}
	pool := x509.NewCertPool()
	for _, data := range pair.Certificate[1:] {
		cert, err := x509.ParseCertificate(data)
		if err != nil {
			return nil, err
		}
		pool.AddCert(cert)
	}
	if _, err = pair.Leaf.Verify(x509.VerifyOptions{DNSName: host, Intermediates: pool}); err != nil {
		return nil, err
	}
	return &pair, nil
}

type certificateCache struct {
	host    string
	current atomic.Pointer[tls.Certificate]
}

func (cache *certificateCache) handshake(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
	pair := cache.current.Load()
	now := time.Now()
	if hello == nil || hello.ServerName != cache.host || pair == nil || pair.Leaf == nil ||
		now.Before(pair.Leaf.NotBefore) || !now.Before(pair.Leaf.NotAfter) {
		return nil, errDenied
	}
	return pair, nil
}

// Our custom listener has no ServeConfig. Check the existing certificate
// even while idle. tsnet decides whether ACME renewal is due and deduplicates
// issuance. It may return the old valid pair while renewing in the background.
func (cache *certificateCache) maintain(ctx context.Context, fetch func(context.Context) (*tls.Certificate, error)) {
	timer := time.NewTimer(time.Hour)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			if ctx.Err() != nil {
				return
			}
			probe, stop := context.WithTimeout(ctx, 2*time.Minute)
			pair, err := fetch(probe)
			valid := err == nil && probe.Err() == nil && pair != nil && pair.Leaf != nil
			stop()
			delay := time.Hour
			if valid {
				cache.current.Store(pair)
			} else if retry, limited := local.RateLimitRetryAfter(err); limited && retry > delay {
				delay = retry
			}
			timer.Reset(delay)
		}
	}
}
