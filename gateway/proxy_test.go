package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

const (
	proxyTestHost = "reader.test.invalid"
	proxyTestID   = "ed6bf302-2ed2-48e6-9b75-e30d49ed8ca1"
	proxyTestBody = `{"requestId":"` + proxyTestID + `","query":"合成问题","scope":"shelf"}`
	proxyTestOK   = `{"version":1,"state":"ok"}`
)

type proxyRoundTrip func(*http.Request) (*http.Response, error)

func (f proxyRoundTrip) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func proxyRequest(method, path, payload string) *http.Request {
	r := httptest.NewRequest(method, path, strings.NewReader(payload))
	r.Host = proxyTestHost + ":8443"
	r.TLS = &tls.ConnectionState{Version: tls.VersionTLS13, HandshakeComplete: true, ServerName: proxyTestHost}
	r.Header.Set("Authorization", "Bearer "+strings.Repeat("x", 43))
	if method == "POST" {
		r.Header.Set("Content-Type", "application/json; charset=UTF-8")
	}
	return r
}

func proxyReply(status int, payload string) *http.Response {
	return &http.Response{
		StatusCode:    status,
		Header:        http.Header{"Content-Type": {"application/json; charset=utf-8"}},
		ContentLength: int64(len(payload)),
		Body:          io.NopCloser(strings.NewReader(payload)),
	}
}

func runProxy(handler http.Handler, r *http.Request) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, r)
	return w
}

func checkProxyError(t *testing.T, w *httptest.ResponseRecorder, status int, code string) {
	t.Helper()
	if w.Code != status || w.Body.String() != `{"version":1,"error":{"code":"`+code+`"}}` {
		t.Fatalf("expected sanitized %d %s, got HTTP %d (%d bytes)", status, code, w.Code, w.Body.Len())
	}
	if w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Content-Type") != "application/json; charset=utf-8" {
		t.Error("unsafe error headers")
	}
}

func TestProxyV1Requests(t *testing.T) {
	for _, tc := range []struct {
		method, path, payload string
		seconds               int
	}{
		{"GET", "/v1/health", "", 16},
		{"GET", "/v1/status", "", 16},
		{"GET", "/v1/collections", "", 16},
		{"POST", "/v1/search", proxyTestBody, 16},
		{"POST", "/v1/search", strings.TrimSuffix(proxyTestBody, "}") + `,"mode":"deep"}`, 49},
		{"POST", "/v1/cancel", `{"requestId":"` + proxyTestID + `"}`, 16},
		{"POST", "/v1/evidence/read", `{"requestId":"` + proxyTestID + `","id":"` +
			strings.Repeat("a", 64) + `","version":"` + strings.Repeat("b", 64) + `"}`, 16},
	} {
		t.Run(tc.path, func(t *testing.T) {
			r := proxyRequest(tc.method, tc.path, tc.payload)
			for _, name := range []string{"Cookie", "User-Agent", "Referer", "X-Api-Key", "X-Request-Id", "Accept-Language"} {
				r.Header.Set(name, "private")
			}
			r.Header.Set("Accept-Encoding", "gzip, br")
			calls := 0
			h := newProxy(proxyRoundTrip(func(out *http.Request) (*http.Response, error) {
				calls++
				if out.Method != tc.method || out.URL.String() != "https://127.0.0.1:7843"+tc.path ||
					out.Host != "127.0.0.1:7843" || out.RequestURI != "" || out.RemoteAddr != "" {
					t.Fatal("upstream must be the fixed TLS loopback URL")
				}
				if until, ok := out.Context().Deadline(); !ok || time.Until(until) > time.Duration(tc.seconds)*time.Second ||
					time.Until(until) < time.Duration(tc.seconds-2)*time.Second {
					t.Fatal("incorrect request deadline")
				}
				for name := range out.Header {
					switch name {
					case "Authorization", "Content-Type", "Accept", "Accept-Encoding":
					default:
						t.Fatal("unexpected upstream header")
					}
				}
				if out.Header.Get("Authorization") != r.Header.Get("Authorization") || out.Header.Get("Accept-Encoding") != "identity" ||
					(tc.method == "POST" && out.Header.Get("Content-Type") != "application/json") {
					t.Fatal("missing or altered protocol header")
				}
				defer out.Body.Close()
				body, err := io.ReadAll(out.Body)
				if err != nil || string(body) != tc.payload {
					t.Fatal("request body changed")
				}
				resp := proxyReply(200, proxyTestOK)
				resp.Header.Set("Set-Cookie", "private")
				resp.Header.Set("Location", "https://private.invalid/")
				resp.Header.Set("X-Private", "secret")
				return resp, nil
			}), proxyTestHost)
			w := runProxy(h, r)
			if calls != 1 || w.Code != 200 || w.Body.String() != proxyTestOK ||
				w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("X-Content-Type-Options") != "nosniff" ||
				w.Header().Get("Set-Cookie") != "" || w.Header().Get("Location") != "" || w.Header().Get("X-Private") != "" {
				t.Fatal("unexpected response or forwarded upstream metadata")
			}
		})
	}
}

func TestProxyRejectsBeforeForwarding(t *testing.T) {
	h := newProxy(proxyRoundTrip(func(*http.Request) (*http.Response, error) {
		t.Fatal("invalid request reached transport")
		return nil, nil
	}), proxyTestHost)
	check := func(r *http.Request, status int, code string) {
		t.Helper()
		checkProxyError(t, runProxy(h, r), status, code)
	}
	for _, path := range []string{
		"https://" + proxyTestHost + ":8443/v1/search", "/v1/%73earch", "/v1/search?", "/v1/search?q=private",
	} {
		check(proxyRequest("POST", path, proxyTestBody), 403, "forbidden")
	}
	for _, path := range []string{"/v1/search/", "/v1//search", "/v1/../v1/search", "/v2/search", "/v1/status", "/v1/health"} {
		check(proxyRequest("POST", path, proxyTestBody), 404, "not_found")
	}
	for _, method := range []string{"GET", "HEAD", "OPTIONS", "PUT", "DELETE", "TRACE", "CONNECT"} {
		r := proxyRequest("GET", "/v1/search", "")
		r.Method = method
		check(r, 404, "not_found")
	}
	for _, alter := range []func(*http.Request){
		func(r *http.Request) { r.Host = "another.invalid:8443" },
		func(r *http.Request) { r.Host = proxyTestHost },
		func(r *http.Request) { r.Host = proxyTestHost + ":443" },
		func(r *http.Request) { r.TLS = nil },
		func(r *http.Request) { r.TLS.HandshakeComplete = false },
		func(r *http.Request) { r.TLS.Version = tls.VersionTLS11 },
		func(r *http.Request) { r.TLS.ServerName = "another.invalid" },
		func(r *http.Request) { r.Header.Set("Connection", "upgrade") },
	} {
		r := proxyRequest("GET", "/v1/health", "")
		alter(r)
		check(r, 403, "forbidden")
	}
	for _, name := range []string{"Origin", "Proxy-Authorization", "Proxy-Connection", "Forwarded",
		"X-Forwarded-For", "X-Forwarded-Host", "Via", "X-Real-IP", "Upgrade", "X-Original-URL"} {
		r := proxyRequest("GET", "/v1/status", "")
		r.Header.Set(name, "")
		check(r, 403, "forbidden")
	}
	for _, auth := range [][]string{nil, {"Bearer short"}, {"Basic private"}, {"Bearer " + strings.Repeat("x", 44)},
		{"Bearer " + strings.Repeat("x", 43), "Bearer " + strings.Repeat("x", 43)}} {
		r := proxyRequest("GET", "/v1/health", "")
		r.Header["Authorization"] = auth
		check(r, 401, "unauthorized")
	}
	for _, alter := range []func(*http.Request){
		func(r *http.Request) { r.Header.Set("Content-Encoding", "gzip") },
		func(r *http.Request) { r.Header.Add("Content-Type", "application/json") },
		func(r *http.Request) { r.Header.Set("Content-Type", "text/plain") },
		func(r *http.Request) { r.Trailer = http.Header{"Authorization": {"private"}} },
		func(r *http.Request) { r.ContentLength++ },
	} {
		r := proxyRequest("POST", "/v1/search", proxyTestBody)
		alter(r)
		check(r, 400, "invalid_request")
	}
	for _, body := range []string{"", "[]", "{", "{}",
		strings.Replace(proxyTestBody, "合成问题", "\xff", 1),
		strings.TrimSuffix(proxyTestBody, "}") + `,"apiKey":"private"}`} {
		check(proxyRequest("POST", "/v1/search", body), 400, "invalid_request")
	}
	check(proxyRequest("POST", "/v1/cancel", proxyTestBody), 400, "invalid_request")
	check(proxyRequest("GET", "/v1/status", "private"), 400, "invalid_request")
	big := proxyRequest("POST", "/v1/search", strings.Repeat("x", 16385))
	check(big, 413, "too_large")
	big.ContentLength = -1
	big.TransferEncoding = []string{"chunked"}
	check(big, 413, "too_large")
}

type proxyBody struct {
	io.Reader
	closed bool
}

func (b *proxyBody) Close() error {
	b.closed = true
	return nil
}

func TestProxyUpstreamFailures(t *testing.T) {
	for _, tc := range []struct {
		status int
		code   string
	}{
		{400, "invalid_request"}, {401, "unauthorized"}, {403, "forbidden"}, {404, "not_found"},
		{409, "conflict"}, {409, "index_stale"}, {413, "too_large"}, {429, "busy"}, {429, "rate_limited"},
		{499, "cancelled"}, {503, "unavailable"}, {503, "model_unavailable"}, {504, "timeout"},
	} {
		t.Run(tc.code, func(t *testing.T) {
			payload := `{"version":1,"error":{"code":"` + tc.code + `","exception":"private"}}`
			b := &proxyBody{Reader: strings.NewReader(payload)}
			if tc.status == 401 || tc.status == 403 {
				b.Reader = nil // A denial must be returned without reading even one byte.
			}
			h := newProxy(proxyRoundTrip(func(*http.Request) (*http.Response, error) {
				resp := proxyReply(tc.status, payload)
				resp.Body = b
				return resp, nil
			}), proxyTestHost)
			checkProxyError(t, runProxy(h, proxyRequest("GET", "/v1/status", "")), tc.status, tc.code)
			if !b.closed {
				t.Fatal("upstream body left open")
			}
		})
	}
	for _, cause := range []error{io.EOF, context.Canceled, context.DeadlineExceeded,
		x509.UnknownAuthorityError{}, errors.New("private exception")} {
		h := newProxy(proxyRoundTrip(func(*http.Request) (*http.Response, error) {
			return nil, cause
		}), proxyTestHost)
		w := runProxy(h, proxyRequest("GET", "/v1/health", ""))
		switch {
		case errors.Is(cause, context.Canceled):
			checkProxyError(t, w, 499, "cancelled")
		case errors.Is(cause, context.DeadlineExceeded):
			checkProxyError(t, w, 504, "timeout")
		default:
			checkProxyError(t, w, 503, "unavailable")
		}
	}
}

func TestProxyRejectsInvalidResponses(t *testing.T) {
	oversize := proxyTestOK + strings.Repeat(" ", (512<<10)+1-len(proxyTestOK))
	for _, resp := range []*http.Response{
		proxyReply(302, proxyTestOK), proxyReply(500, "private"), proxyReply(504, "private"),
		proxyReply(504, `{"version":1,"error":{"code":"forbidden"}}`),
		proxyReply(200, `{"version":2}`), proxyReply(200, `{"version":1,"error":{"code":"private"}}`),
		proxyReply(200, oversize), proxyReply(200, "not JSON"), proxyReply(200, proxyTestOK+"\xff"),
	} {
		assertInvalidResponse(t, resp)
	}
	for _, alter := range []func(*http.Response){
		func(r *http.Response) { r.ContentLength++ },
		func(r *http.Response) { r.Header.Set("Content-Encoding", "gzip") },
		func(r *http.Response) { r.Header.Set("Content-Type", "text/html") },
		func(r *http.Response) { r.Uncompressed = true },
		func(r *http.Response) { r.Body = nil },
	} {
		resp := proxyReply(200, proxyTestOK)
		alter(resp)
		assertInvalidResponse(t, resp)
	}
	unbounded := proxyReply(200, oversize+"private")
	unbounded.ContentLength = -1
	buf := bytes.NewBufferString(oversize + "private")
	b := &proxyBody{Reader: buf}
	unbounded.Body = b
	assertInvalidResponse(t, unbounded)
	if !b.closed || buf.String() != "private" {
		t.Fatal("unbounded response read or leaked body")
	}
}

func assertInvalidResponse(t *testing.T, response *http.Response) {
	t.Helper()
	calls := 0
	h := newProxy(proxyRoundTrip(func(*http.Request) (*http.Response, error) {
		calls++
		return response, nil
	}), proxyTestHost)
	checkProxyError(t, runProxy(h, proxyRequest("GET", "/v1/status", "")), 503, "unavailable")
	if calls != 1 {
		t.Fatal("unexpected upstream retry or redirect")
	}
}

func TestProxyConcurrentCancellation(t *testing.T) {
	started := make(chan struct{}, 2)
	ended := make(chan *httptest.ResponseRecorder, 2)
	h := newProxy(proxyRoundTrip(func(r *http.Request) (*http.Response, error) {
		if r.URL.Path == "/v1/cancel" {
			return proxyReply(200, `{"version":1,"state":"cancelled"}`), nil
		}
		if r.URL.Path == "/v1/health" {
			return proxyReply(200, proxyTestOK), nil
		}
		started <- struct{}{}
		<-r.Context().Done()
		return nil, r.Context().Err()
	}), proxyTestHost)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	for i := 0; i < 2; i++ {
		go func() {
			ended <- runProxy(h, proxyRequest("POST", "/v1/search", proxyTestBody).WithContext(ctx))
		}()
		select {
		case <-started:
		case <-time.After(2 * time.Second):
			t.Fatal("query did not start")
		}
	}
	health := proxyRequest("GET", "/v1/health", "")
	checkProxyError(t, runProxy(h, health), 429, "busy")
	stop := proxyRequest("POST", "/v1/cancel", `{"requestId":"`+proxyTestID+`"}`)
	if runProxy(h, stop).Code != 200 {
		t.Fatal("no cancellation capacity during concurrent queries")
	}
	cancel()
	for i := 0; i < 2; i++ {
		select {
		case w := <-ended:
			checkProxyError(t, w, 499, "cancelled")
		case <-time.After(2 * time.Second):
			t.Fatal("client disconnect did not propagate")
		}
	}
	if runProxy(h, proxyRequest("GET", "/v1/health", "")).Code != 200 {
		t.Fatal("query capacity was not restored")
	}
}

func TestWorkspaceOnlyLargerBody(t *testing.T) {
	calls := 0
	h := newProxy(proxyRoundTrip(func(r *http.Request) (*http.Response, error) {
		calls++
		if r.URL.Path != "/v1/workspace" {
			t.Fatal("route")
		}
		return proxyReply(200, `{"version":1,"value":"`+strings.Repeat("x", responseLimit)+`"}`), nil
	}), proxyTestHost)
	payload := `{"requestId":"` + proxyTestID + `","session":"` + proxyTestID + `","method":"vault:draft","args":["` + strings.Repeat("x", requestLimit) + `"]}`
	if w := runProxy(h, proxyRequest("POST", "/v1/workspace", payload)); w.Code != 200 || w.Body.Len() < responseLimit {
		t.Fatal("large workspace")
	}
	checkProxyError(t, runProxy(h, proxyRequest("POST", "/v1/search", payload)), 413, "too_large")
	checkProxyError(t, runProxy(h, proxyRequest("POST", "/v1/workspace", proxyTestBody)), 400, "invalid_request")
	if calls != 1 {
		t.Fatal("scope")
	}
}
