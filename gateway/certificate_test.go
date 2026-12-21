//go:build ts_omit_logtail && ts_omit_peerapiserver

package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

const testCertificateHost = "rag-hub.test.invalid"

// The fetch callback stands in for the already verified certificate chain.
func syntheticCertificate(lifetime time.Duration) *tls.Certificate {
	now := time.Now()
	return &tls.Certificate{Leaf: &x509.Certificate{
		DNSNames:  []string{testCertificateHost},
		NotBefore: now.Add(-time.Minute),
		NotAfter:  now.Add(lifetime),
	}}
}

func TestCertificateIdleRefresh(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cache := &certificateCache{host: testCertificateHost}
		old := syntheticCertificate(3 * time.Hour)
		next := syntheticCertificate(24 * time.Hour)
		cache.current.Store(old)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		var calls atomic.Int32
		go cache.maintain(ctx, func(context.Context) (*tls.Certificate, error) {
			if calls.Add(1) == 1 {
				return nil, errors.New("temporary refresh failure")
			}
			return next, nil
		})
		synctest.Wait()
		time.Sleep(time.Hour - time.Nanosecond)
		synctest.Wait()
		if calls.Load() != 0 {
			t.Fatal("unexpected refresh before the first hour")
		}
		time.Sleep(time.Nanosecond)
		synctest.Wait()
		if calls.Load() != 1 || cache.current.Load() != old {
			t.Fatal("the first idle refresh must retain the valid certificate on failure")
		}
		hello := &tls.ClientHelloInfo{ServerName: testCertificateHost}
		if cert, err := cache.handshake(hello); err != nil || cert != old {
			t.Fatal("failed refresh interrupted a valid handshake")
		}
		synctest.Wait()
		if calls.Load() != 1 {
			t.Fatal("handshake triggered another refresh")
		}
		time.Sleep(time.Hour)
		synctest.Wait()
		if cert, err := cache.handshake(hello); err != nil || cert != next || calls.Load() != 2 {
			t.Fatal("the second hourly refresh did not switch to the verified replacement")
		}
	})
}

func TestCertificateHandshakeRestrictions(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cache := &certificateCache{host: testCertificateHost}
		cache.current.Store(syntheticCertificate(time.Hour))
		reject := func(name string) {
			t.Helper()
			cert, err := cache.handshake(&tls.ClientHelloInfo{ServerName: name})
			if err == nil || cert != nil {
				t.Fatal("handshake disclosed a certificate for invalid SNI or after expiry")
			}
		}
		reject("")
		reject("unrelated.test.invalid")
		time.Sleep(time.Hour + time.Second)
		reject(testCertificateHost)
	})
}

func TestCertificateRefreshDoesNotOverlap(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cache := &certificateCache{host: testCertificateHost}
		cache.current.Store(syntheticCertificate(24 * time.Hour))
		ctx, cancel := context.WithCancel(context.Background())
		release := make(chan struct{})
		defer close(release)
		defer cancel()
		var calls atomic.Int32
		go cache.maintain(ctx, func(context.Context) (*tls.Certificate, error) {
			calls.Add(1)
			// Simulate a slow provider that has not returned even after its deadline.
			<-release
			return nil, errors.New("provider stopped")
		})
		synctest.Wait()
		time.Sleep(3*time.Hour + time.Second)
		synctest.Wait()
		if calls.Load() != 1 {
			t.Fatal("refreshes overlapped while the first fetch was still in flight")
		}
	})
}

func TestCertificateShutdownCancelsFetch(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cache := &certificateCache{host: testCertificateHost}
		cache.current.Store(syntheticCertificate(24 * time.Hour))
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		started := make(chan struct{})
		stopped := make(chan struct{})
		result := make(chan error, 1)
		go func() {
			defer close(stopped)
			cache.maintain(ctx, func(fetchCtx context.Context) (*tls.Certificate, error) {
				close(started)
				<-fetchCtx.Done()
				result <- fetchCtx.Err()
				return nil, fetchCtx.Err()
			})
		}()
		synctest.Wait()
		time.Sleep(time.Hour)
		synctest.Wait()
		select {
		case <-started:
		default:
			t.Fatal("no in-flight refresh to cancel")
		}
		cancel()
		synctest.Wait()
		select {
		case err := <-result:
			if !errors.Is(err, context.Canceled) {
				t.Fatal("refresh timed out instead of observing shutdown")
			}
		default:
			t.Fatal("shutdown did not cancel the in-flight refresh")
		}
		select {
		case <-stopped:
		default:
			t.Fatal("certificate maintenance did not exit")
		}
	})
}
