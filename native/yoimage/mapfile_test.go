package main

import (
	"bytes"
	"math/rand"
	"strings"
	"testing"
)

// SetRange is checked against a per-unit model, with random edits.
func TestSetRangeMatchesAModel(t *testing.T) {
	const size = 500
	rng := rand.New(rand.NewSource(1))
	sts := []Status{NonTried, NonTrimmed, NonScraped, Bad, Finished}
	m := NewMap(size)
	model := make([]Status, size)
	for i := range model {
		model[i] = NonTried
	}
	for n := 0; n < 3000; n++ {
		pos := rng.Int63n(size)
		sz := 1 + rng.Int63n(size-pos)
		st := sts[rng.Intn(len(sts))]
		m.SetRange(pos, sz, st)
		for i := pos; i < pos+sz; i++ {
			model[i] = st
		}
		// invariants: contiguous, covers everything, no equal neighbours
		var next int64
		for k, b := range m.Blocks {
			if b.Pos != next || b.Size <= 0 {
				t.Fatalf("step %d: block %d breaks contiguity: %+v", n, k, m.Blocks)
			}
			if k > 0 && m.Blocks[k-1].St == b.St {
				t.Fatalf("step %d: equal neighbours not merged", n)
			}
			next = b.End()
		}
		if next != size {
			t.Fatalf("step %d: map covers %d of %d", n, next, size)
		}
	}
	for _, b := range m.Blocks {
		for i := b.Pos; i < b.End(); i++ {
			if model[i] != b.St {
				t.Fatalf("unit %d: map says %c, model says %c", i, b.St, model[i])
			}
		}
	}
}

func TestNextClipsToTheSearchStart(t *testing.T) {
	m := NewMap(100)
	m.SetRange(10, 20, Bad)
	m.SetRange(50, 10, Bad)
	b, ok := m.Next(Bad, 0)
	if !ok || b.Pos != 10 || b.Size != 20 {
		t.Fatalf("%+v", b)
	}
	b, ok = m.Next(Bad, 15)
	if !ok || b.Pos != 15 || b.Size != 15 {
		t.Fatalf("clipped: %+v", b)
	}
	if b, _ = m.Next(Bad, 30); b.Pos != 50 {
		t.Fatalf("%+v", b)
	}
	if _, ok = m.Next(Bad, 60); ok {
		t.Fatal("nothing after 60")
	}
}

func TestMapTextRoundTrip(t *testing.T) {
	m := NewMap(1 << 20)
	m.SetRange(4096, 8192, Finished)
	m.SetRange(100000, 512, Bad)
	var buf bytes.Buffer
	if err := m.Write(&buf, "yoimage a b"); err != nil {
		t.Fatal(err)
	}
	back, err := ReadMap(strings.NewReader(buf.String()), m.Size)
	if err != nil {
		t.Fatal(err)
	}
	if len(back.Blocks) != len(m.Blocks) {
		t.Fatalf("blocks: %d vs %d", len(back.Blocks), len(m.Blocks))
	}
	for i := range m.Blocks {
		if back.Blocks[i] != m.Blocks[i] {
			t.Fatalf("block %d: %+v vs %+v", i, back.Blocks[i], m.Blocks[i])
		}
	}
}

func TestReadsAMapMadeByGnuDdrescue(t *testing.T) {
	text := `# Mapfile. Created by GNU ddrescue version 1.27
# Command line: ddrescue /dev/sdb out.img out.map
# Start time:   2026-12-01 10:00:00
# Current time: 2026-12-01 10:30:00
# Finished
# current_pos  current_status  current_pass
0x7FFFF000     +               1
#      pos        size  status
0x00000000  0x0001F000  +
0x0001F000  0x00000200  -
0x0001F200  0x00060E00  +
`
	m, err := ReadMap(strings.NewReader(text), 0x80000)
	if err != nil {
		t.Fatal(err)
	}
	if m.Total(Bad) != 0x200 || m.Total(Finished) != 0x80000-0x200 {
		t.Fatalf("%+v", m.Blocks)
	}
}

func TestMapErrors(t *testing.T) {
	cases := map[string]string{
		"gap":          "0x0 ? 1\n0x0 0x10 +\n0x20 0x10 +\n",
		"bad status":   "0x0 ? 1\n0x0 0x10 X\n",
		"empty":        "# nothing\n",
		"too big":      "0x0 ? 1\n0x0 0x2000 +\n",
		"bad position": "zzz ? 1\n0x0 0x10 +\n",
	}
	for name, text := range cases {
		if _, err := ReadMap(strings.NewReader(text), 0x1000); err == nil {
			t.Errorf("%s: expected an error", name)
		}
	}
	m, err := ReadMap(strings.NewReader("0x0 ? 1\n0x0 0x10 +\n"), 0x100) // shorter map: rest untried
	if err != nil || m.Total(NonTried) != 0xF0 {
		t.Fatalf("a short map should be extended with untried space: %v %+v", err, m)
	}
}

func TestParseSize(t *testing.T) {
	for in, want := range map[string]int64{"512": 512, "64K": 65536, "1M": 1 << 20, "2G": 2 << 30, "4kb": 4096, "0x10": 16} {
		got, err := parseSize(in)
		if err != nil || got != want {
			t.Errorf("%s: %d %v", in, got, err)
		}
	}
	if _, err := parseSize("abc"); err == nil {
		t.Error("abc should not parse")
	}
}
