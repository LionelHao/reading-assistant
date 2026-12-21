// Package identity owns the private, persistent tsnet state for this service.
package identity

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"syscall"

	"tailscale.com/client/local"
	"tailscale.com/ipn"
	"tailscale.com/tsnet"
)

const Name = "rag-hub"

var ErrState = errors.New("private state unavailable")

func Safe(info os.FileInfo, dir bool) bool {
	if info == nil || !dir && !info.Mode().IsRegular() || info.IsDir() != dir || info.Mode().Perm()&0077 != 0 {
		return false
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	return ok && st.Uid == uint32(os.Getuid()) && (dir || st.Nlink == 1)
}

func Root() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) {
		return "", ErrState
	}
	return filepath.Join(home, "Library", "Application Support", "ReadingRAG"), nil
}

// Opening an existing node never implicitly creates a new enrollment.
func Open(enroll bool) (*tsnet.Server, func(), error) {
	root, err := Root()
	if err != nil {
		return nil, nil, err
	}
	dir := filepath.Join(root, "network")
	for _, part := range []string{root, dir} {
		if enroll {
			if err = os.Mkdir(part, 0700); err != nil && !os.IsExist(err) {
				return nil, nil, ErrState
			}
		}
		info, err := os.Lstat(part)
		if err != nil || !Safe(info, true) {
			return nil, nil, ErrState
		}
	}
	lock, err := os.Open(dir)
	if err != nil {
		return nil, nil, ErrState
	}
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lock.Close()
		return nil, nil, ErrState
	}
	st, err := os.Lstat(filepath.Join(dir, "tailscaled.state"))
	if (err != nil && (!os.IsNotExist(err) || !enroll)) || (err == nil && !Safe(st, false)) {
		lock.Close()
		return nil, nil, ErrState
	}
	silent := func(string, ...any) {}
	s := &tsnet.Server{Dir: dir, Hostname: Name, UserLogf: silent, Logf: silent}
	return s, func() { s.Close(); lock.Close() }, nil
}

func Shields(ctx context.Context, c *local.Client, enabled bool) error {
	p, err := c.EditPrefs(ctx, &ipn.MaskedPrefs{Prefs: ipn.Prefs{ShieldsUp: enabled}, ShieldsUpSet: true})
	if err != nil || p == nil || p.ShieldsUp != enabled {
		return ErrState
	}
	return nil
}
