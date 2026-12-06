package main

// The map records what is known about every byte of the drive. The text format is the
// same one GNU ddrescue uses, so a map made by either tool can resume the other and the
// YoRecover web app can read it.

import (
	"bufio"
	"fmt"
	"io"
	"sort"
	"strconv"
	"strings"
)

// Status of a stretch of the drive.
type Status byte

const (
	NonTried   Status = '?' // not read yet
	NonTrimmed Status = '*' // a large read failed here; edges not yet tried sector by sector
	NonScraped Status = '/' // inside a failed area; not yet tried sector by sector
	Bad        Status = '-' // sectors that could not be read
	Finished   Status = '+' // copied
)

func validStatus(c byte) bool {
	switch Status(c) {
	case NonTried, NonTrimmed, NonScraped, Bad, Finished:
		return true
	}
	return false
}

type Block struct {
	Pos, Size int64
	St        Status
}

func (b Block) End() int64 { return b.Pos + b.Size }

type Map struct {
	Size      int64
	Blocks    []Block // sorted, contiguous, covering [0, Size)
	CurPos    int64
	CurStatus Status
	CurPass   int
}

func NewMap(size int64) *Map {
	m := &Map{Size: size, CurStatus: NonTried, CurPass: 1}
	if size > 0 {
		m.Blocks = []Block{{0, size, NonTried}}
	}
	return m
}

// SetRange marks [pos, pos+size) with a status, splitting and merging blocks as needed.
func (m *Map) SetRange(pos, size int64, st Status) {
	if size <= 0 {
		return
	}
	end := pos + size
	if pos < 0 || end > m.Size {
		panic(fmt.Sprintf("range %d+%d outside the map (size %d)", pos, size, m.Size))
	}
	i := sort.Search(len(m.Blocks), func(k int) bool { return m.Blocks[k].End() > pos })
	j := i
	var head, tail []Block
	for j < len(m.Blocks) && m.Blocks[j].Pos < end {
		b := m.Blocks[j]
		if b.Pos < pos {
			head = append(head, Block{b.Pos, pos - b.Pos, b.St})
		}
		if b.End() > end {
			tail = append(tail, Block{end, b.End() - end, b.St})
		}
		j++
	}
	seg := append(append(head, Block{pos, size, st}), tail...)
	nb := make([]Block, 0, len(m.Blocks)+len(seg))
	nb = append(nb, m.Blocks[:i]...)
	nb = append(nb, seg...)
	nb = append(nb, m.Blocks[j:]...)
	// merge equal neighbours around the edit
	out := nb[:0:0]
	for _, b := range nb {
		if n := len(out); n > 0 && out[n-1].St == b.St && out[n-1].End() == b.Pos {
			out[n-1].Size += b.Size
		} else {
			out = append(out, b)
		}
	}
	m.Blocks = out
}

// Next returns the first block with status st that ends after `from`, clipped to start at `from`.
func (m *Map) Next(st Status, from int64) (Block, bool) {
	i := sort.Search(len(m.Blocks), func(k int) bool { return m.Blocks[k].End() > from })
	for ; i < len(m.Blocks); i++ {
		b := m.Blocks[i]
		if b.St != st {
			continue
		}
		if b.Pos < from {
			b.Size -= from - b.Pos
			b.Pos = from
		}
		return b, true
	}
	return Block{}, false
}

func (m *Map) Total(st Status) int64 {
	var n int64
	for _, b := range m.Blocks {
		if b.St == st {
			n += b.Size
		}
	}
	return n
}

// Unreadable is everything that is not copied yet or could not be copied.
func (m *Map) Unreadable() int64 { return m.Size - m.Total(Finished) }

func (m *Map) Write(w io.Writer, cmdline string) error {
	bw := bufio.NewWriter(w)
	fmt.Fprintf(bw, "# Mapfile. Created by YoImage %s\n", version)
	fmt.Fprintf(bw, "# Command line: %s\n", cmdline)
	fmt.Fprintf(bw, "# current_pos  current_status  current_pass\n")
	fmt.Fprintf(bw, "0x%08X     %c               %d\n", m.CurPos, m.CurStatus, m.CurPass)
	fmt.Fprintf(bw, "#      pos        size  status\n")
	for _, b := range m.Blocks {
		fmt.Fprintf(bw, "0x%08X  0x%08X  %c\n", b.Pos, b.Size, b.St)
	}
	return bw.Flush()
}

// ReadMap parses a map. The drive must be `size` bytes: a shorter map is extended with
// untried space, a longer one is an error (it belongs to a different drive).
func ReadMap(r io.Reader, size int64) (*Map, error) {
	m := &Map{CurStatus: NonTried, CurPass: 1}
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	haveStatusLine := false
	var next int64
	for ln := 1; sc.Scan(); ln++ {
		line := strings.TrimSpace(sc.Text())
		if line == "" || line[0] == '#' {
			continue
		}
		f := strings.Fields(line)
		if !haveStatusLine {
			if len(f) < 2 || len(f[1]) != 1 || !validStatus(f[1][0]) {
				return nil, fmt.Errorf("map line %d: expected the current position line", ln)
			}
			pos, err := strconv.ParseInt(f[0], 0, 64)
			if err != nil {
				return nil, fmt.Errorf("map line %d: bad position", ln)
			}
			m.CurPos, m.CurStatus = pos, Status(f[1][0])
			if len(f) > 2 {
				if p, err := strconv.Atoi(f[2]); err == nil {
					m.CurPass = p
				}
			}
			haveStatusLine = true
			continue
		}
		if len(f) < 3 || len(f[2]) != 1 || !validStatus(f[2][0]) {
			return nil, fmt.Errorf("map line %d: expected \"position size status\"", ln)
		}
		pos, e1 := strconv.ParseInt(f[0], 0, 64)
		sz, e2 := strconv.ParseInt(f[1], 0, 64)
		if e1 != nil || e2 != nil || sz <= 0 {
			return nil, fmt.Errorf("map line %d: bad number", ln)
		}
		if pos != next {
			return nil, fmt.Errorf("map line %d: blocks are not contiguous (expected position %d)", ln, next)
		}
		m.Blocks = append(m.Blocks, Block{pos, sz, Status(f[2][0])})
		next = pos + sz
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	if !haveStatusLine || len(m.Blocks) == 0 {
		return nil, fmt.Errorf("the map has no blocks")
	}
	if next > size {
		return nil, fmt.Errorf("the map covers %d bytes but the drive is only %d bytes: it belongs to a different drive", next, size)
	}
	m.Size = next
	if next < size {
		m.Blocks = append(m.Blocks, Block{next, size - next, NonTried})
		m.Size = size
	}
	// normalise (merge equal neighbours)
	out := m.Blocks[:0]
	for _, b := range m.Blocks {
		if n := len(out); n > 0 && out[n-1].St == b.St {
			out[n-1].Size += b.Size
		} else {
			out = append(out, b)
		}
	}
	m.Blocks = out
	return m, nil
}
