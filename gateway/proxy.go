package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	proxyUpstream = "https://127.0.0.1:7843"
	requestLimit  = 16 << 10
	responseLimit = 512 << 10
)

var (
	proxyBearer = regexp.MustCompile(`^Bearer [a-zA-Z0-9_-]{43}$`)
	proxyJSON   = regexp.MustCompile(`(?i)^application/json(;[ \t]*charset=utf-8)?$`)
)

func directRequest(r *http.Request, hostname string) bool {
	if hostname == "" || r.Host != hostname+":8443" || r.TLS == nil ||
		!r.TLS.HandshakeComplete || r.TLS.Version < tls.VersionTLS12 ||
		!strings.EqualFold(r.TLS.ServerName, hostname) {
		return false
	}
	// Accept only the literal origin-form target seen on the wire.
	u := r.URL
	if u.IsAbs() || u.Host != "" || u.User != nil || u.Opaque != "" ||
		u.ForceQuery || u.RawQuery != "" || u.Fragment != "" || u.RawPath != "" ||
		r.RequestURI != u.Path {
		return false
	}
	for name := range r.Header {
		key := strings.ToLower(name)
		switch key {
		case "origin", "forwarded", "via", "x-real-ip", "upgrade", "x-original-url",
			"x-rewrite-url", "x-http-method-override":
			return false
		}
		if strings.HasPrefix(key, "x-forwarded-") || strings.HasPrefix(key, "proxy-") {
			return false
		}
	}
	for _, value := range r.Header.Values("Connection") {
		if !strings.EqualFold(value, "close") && !strings.EqualFold(value, "keep-alive") {
			return false
		}
	}
	return true
}

func jsonHeaders(h http.Header) bool {
	values := h.Values("Content-Type")
	return len(values) == 1 && proxyJSON.MatchString(values[0]) && len(h.Values("Content-Encoding")) == 0
}

func proxyError(w http.ResponseWriter, status int, code string) {
	w.WriteHeader(status)
	// Only local constants reach this response. Upstream diagnostics stay private.
	_, _ = io.WriteString(w, `{"version":1,"error":{"code":"`+code+`"}}`)
}

// Keep the proxy's data boundary narrow. The upstream validates field values,
// cross-field constraints, device authorization and retrieval scope.
func proxyFields(path string, data []byte) (deep, ok bool) {
	var fields map[string]json.RawMessage
	if !utf8.Valid(data) || json.Unmarshal(data, &fields) != nil || fields["requestId"] == nil {
		return false, false
	}
	for name := range fields {
		switch name {
		case "requestId":
		case "method", "session", "args":
			if path != "/v1/workspace" {
				return false, false
			}
		case "id", "version":
			if path != "/v1/evidence/read" {
				return false, false
			}
		case "query", "scope", "currentDocument", "documents", "projects", "exclude", "mode", "limit":
			if path != "/v1/search" {
				return false, false
			}
		default:
			return false, false
		}
	}
	var mode string
	if raw, present := fields["mode"]; present && json.Unmarshal(raw, &mode) != nil {
		return false, false
	}
	return mode == "deep", true
}

func newProxy(transport http.RoundTripper, hostname string) http.Handler {
	active := make(chan struct{}, 2)
	workspace := make(chan struct{}, 4)
	// A caller can still cancel a query when both retrieval slots are busy.
	cancelling := make(chan struct{}, 1)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if !directRequest(r, hostname) {
			proxyError(w, 403, "forbidden")
			return
		}
		auth := r.Header.Values("Authorization")
		if len(auth) != 1 || !proxyBearer.MatchString(auth[0]) {
			proxyError(w, 401, "unauthorized")
			return
		}
		slots := active
		inputLimit, outputLimit := requestLimit, responseLimit
		switch r.Method + " " + r.URL.Path {
		case "GET /v1/health", "GET /v1/status", "GET /v1/collections",
			"POST /v1/search", "POST /v1/evidence/read":
		case "POST /v1/workspace":
			slots = workspace
			inputLimit, outputLimit = 8<<20, 128<<20
		case "POST /v1/cancel":
			slots = cancelling
		default:
			proxyError(w, 404, "not_found")
			return
		}
		select {
		case slots <- struct{}{}:
			defer func() { <-slots }()
		default:
			proxyError(w, 429, "busy")
			return
		}
		if r.ContentLength > int64(inputLimit) {
			proxyError(w, 413, "too_large")
			return
		}
		get := r.Method == http.MethodGet
		if len(r.Trailer) > 0 || len(r.Header.Values("Content-Encoding")) > 0 ||
			(get && (r.ContentLength != 0 || len(r.TransferEncoding) > 0)) || (!get && !jsonHeaders(r.Header)) {
			proxyError(w, 400, "invalid_request")
			return
		}
		data, err := io.ReadAll(io.LimitReader(r.Body, int64(inputLimit+1)))
		if len(data) > inputLimit {
			proxyError(w, 413, "too_large")
			return
		}
		if err != nil || len(r.Trailer) > 0 || (r.ContentLength >= 0 && int64(len(data)) != r.ContentLength) {
			proxyError(w, 400, "invalid_request")
			return
		}
		// Give the service one second beyond its 15/48 s budget to reply.
		timeout := 16 * time.Second
		if !get {
			deep, ok := proxyFields(r.URL.Path, data)
			if !ok {
				proxyError(w, 400, "invalid_request")
				return
			}
			if r.URL.Path == "/v1/workspace" {
				timeout = 260 * time.Second
			} else if deep {
				timeout = 49 * time.Second
			}
		}
		ctx, cancel := context.WithTimeout(r.Context(), timeout)
		defer cancel()
		out, err := http.NewRequestWithContext(ctx, r.Method, proxyUpstream+r.URL.Path, bytes.NewReader(data))
		if err != nil || transport == nil {
			proxyError(w, 503, "unavailable")
			return
		}
		out.Header.Set("Authorization", auth[0])
		out.Header.Set("Accept", "application/json")
		out.Header.Set("Accept-Encoding", "identity")
		if !get {
			out.Header.Set("Content-Type", "application/json")
		}
		// RoundTrip performs no redirects. Never reuse the incoming request,
		// cookies, proxy headers or client-supplied connection settings.
		resp, err := transport.RoundTrip(out)
		if resp != nil && resp.Body != nil {
			defer resp.Body.Close()
		}
		if err != nil || resp == nil {
			var timed net.Error
			switch {
			case errors.Is(ctx.Err(), context.Canceled), errors.Is(err, context.Canceled):
				proxyError(w, 499, "cancelled")
			case errors.Is(ctx.Err(), context.DeadlineExceeded), errors.As(err, &timed) && timed.Timeout():
				proxyError(w, 504, "timeout")
			default:
				proxyError(w, 503, "unavailable")
			}
			return
		}
		proxyResponse(w, ctx, resp, outputLimit)
	})
}

func proxyResponse(w http.ResponseWriter, ctx context.Context, resp *http.Response, limit int) {
	// An already received denial must never become a timeout that enables
	// offline fallback, even if the upstream disconnects during its error body.
	status := resp.StatusCode
	switch status {
	case 400, 401, 403, 404, 413, 499:
		code := map[int]string{400: "invalid_request", 401: "unauthorized", 403: "forbidden",
			404: "not_found", 413: "too_large", 499: "cancelled"}
		proxyError(w, status, code[status])
		return
	case 200, 409, 429, 503, 504:
	default:
		proxyError(w, 503, "unavailable")
		return
	}
	var data []byte
	var reply struct {
		Version int
		Error   *struct{ Code string }
	}
	if resp.Body != nil && resp.ContentLength <= int64(limit) && !resp.Uncompressed && jsonHeaders(resp.Header) {
		body, err := io.ReadAll(io.LimitReader(resp.Body, int64(limit+1)))
		if err == nil && len(body) <= limit && (resp.ContentLength < 0 || int64(len(body)) == resp.ContentLength) &&
			utf8.Valid(body) && json.Unmarshal(body, &reply) == nil && reply.Version == 1 {
			data = body
		}
	}
	if status == 200 && data != nil && reply.Error == nil && ctx.Err() == nil {
		_, _ = w.Write(data)
		return
	}
	code := ""
	if data != nil && reply.Error != nil {
		code = reply.Error.Code
	}
	switch {
	case status == 409 && code == "conflict":
		proxyError(w, 409, "conflict")
	case status == 409:
		proxyError(w, 409, "index_stale")
	case status == 429 && code == "rate_limited":
		proxyError(w, 429, "rate_limited")
	case status == 429:
		proxyError(w, 429, "busy")
	case status == 503 && code == "model_unavailable":
		proxyError(w, 503, "model_unavailable")
	case status == 504 && code == "timeout":
		proxyError(w, 504, "timeout")
	default:
		proxyError(w, 503, "unavailable")
	}
}
