package main

import (
	"fmt"
	"io"
	"strconv"
	"strings"
	"sync"
)

// Source is a drive (or an image file) opened for reading only.
type Source struct {
	R      io.ReaderAt
	Size   int64
	Sector int64
	Name   string
	Close  func() error
}

// parseSize understands 4096, 64K, 1M, 2G (binary multiples).
func parseSize(s string) (int64, error) {
	s = strings.TrimSpace(strings.ToUpper(s))
	mult := int64(1)
	for suf, m := range map[string]int64{"K": 1 << 10, "M": 1 << 20, "G": 1 << 30, "T": 1 << 40} {
		if strings.HasSuffix(s, suf) || strings.HasSuffix(s, suf+"B") {
			mult = m
			s = strings.TrimSuffix(strings.TrimSuffix(s, "B"), suf)
			break
		}
	}
	n, err := strconv.ParseInt(strings.TrimSpace(s), 0, 64)
	if err != nil || n < 0 {
		return 0, fmt.Errorf("%q is not a size", s)
	}
	return n * mult, nil
}

func humanBytes(n int64) string {
	const u = 1024.0
	f := float64(n)
	for _, s := range []string{"bytes", "KiB", "MiB", "GiB", "TiB"} {
		if f < u || s == "TiB" {
			if s == "bytes" {
				return fmt.Sprintf("%d bytes", n)
			}
			return fmt.Sprintf("%.1f %s", f, s)
		}
		f /= u
	}
	return ""
}

// -- test mode: pretend parts of a drive are damaged ---------------------------------------------

type badRange struct{ Pos, Size int64 }

// faultyReader makes reads that touch a bad range fail, like a drive with damaged sectors.
// `healthy` ranges stop failing once heal() is called (a drive that recovered).
type faultyReader struct {
	r      io.ReaderAt
	mu     sync.Mutex
	bad    []badRange
	failed int64 // number of failed reads, for tests
}

func (f *faultyReader) ReadAt(p []byte, off int64) (int, error) {
	end := off + int64(len(p))
	f.mu.Lock()
	for _, b := range f.bad {
		if off < b.Pos+b.Size && end > b.Pos {
			f.failed++
			f.mu.Unlock()
			// like a real drive: sectors before the damage may arrive, the rest does not
			good := int64(0)
			if b.Pos > off {
				good = b.Pos - off
				n, _ := f.r.ReadAt(p[:good], off)
				return n, fmt.Errorf("input/output error (simulated bad sector at %d)", b.Pos)
			}
			return int(good), fmt.Errorf("input/output error (simulated bad sector at %d)", off)
		}
	}
	f.mu.Unlock()
	return f.r.ReadAt(p, off)
}

func (f *faultyReader) heal() {
	f.mu.Lock()
	f.bad = nil
	f.mu.Unlock()
}

func parseBadRanges(spec string) ([]badRange, error) {
	var out []badRange
	for _, part := range strings.Split(spec, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		a, b, ok := strings.Cut(part, "+")
		if !ok {
			return nil, fmt.Errorf("%q: use START+LENGTH, for example 1M+64K", part)
		}
		pos, e1 := parseSize(a)
		n, e2 := parseSize(b)
		if e1 != nil || e2 != nil || n <= 0 {
			return nil, fmt.Errorf("%q: use START+LENGTH, for example 1M+64K", part)
		}
		out = append(out, badRange{pos, n})
	}
	return out, nil
}
