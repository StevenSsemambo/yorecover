package main

import (
	"bytes"
	"context"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const sector = 512

func randomDisk(t *testing.T, size int, seed int64) []byte {
	t.Helper()
	b := make([]byte, size)
	rand.New(rand.NewSource(seed)).Read(b)
	return b
}

func tempOut(t *testing.T, size int64) *os.File {
	t.Helper()
	f, err := os.Create(filepath.Join(t.TempDir(), "out.img"))
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(size); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { f.Close() })
	return f
}

func readAll(t *testing.T, f *os.File) []byte {
	t.Helper()
	b, err := os.ReadFile(f.Name())
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func newRescuer(src interface {
	ReadAt([]byte, int64) (int, error)
}, out *os.File, m *Map, retries int) *Rescuer {
	return &Rescuer{
		Src: src, Out: out, Map: m, Sector: sector, Block: 64 * 1024,
		MinSkip: 8 * 1024, MaxSkip: 256 * 1024, Retries: retries,
	}
}

// expected = the source with every damaged sector zeroed
func zeroBad(disk []byte, bad []badRange) []byte {
	want := append([]byte(nil), disk...)
	for _, b := range bad {
		lo := b.Pos / sector * sector
		hi := (b.Pos + b.Size + sector - 1) / sector * sector
		for i := lo; i < hi && i < int64(len(want)); i++ {
			want[i] = 0
		}
	}
	return want
}

func badBlocks(m *Map) []Block {
	var out []Block
	for _, b := range m.Blocks {
		if b.St != Finished {
			out = append(out, b)
		}
	}
	return out
}

func TestCleanDriveIsCopiedExactly(t *testing.T) {
	disk := randomDisk(t, 3*1024*1024+4*sector, 1)
	out := tempOut(t, int64(len(disk)))
	m := NewMap(int64(len(disk)))
	if err := newRescuer(bytes.NewReader(disk), out, m, 1).Run(); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(readAll(t, out), disk) {
		t.Fatal("image differs from the source")
	}
	if len(m.Blocks) != 1 || m.Blocks[0].St != Finished || m.Unreadable() != 0 {
		t.Fatalf("map should be one finished block, got %+v", m.Blocks)
	}
}

func TestDamagedSectorsAreIsolatedExactly(t *testing.T) {
	disk := randomDisk(t, 4*1024*1024, 2)
	bad := []badRange{{700*sector + 100, 3 * sector}, {3000 * sector, sector}, {7000 * sector, 1}}
	f := &faultyReader{r: bytes.NewReader(disk), bad: bad}
	out := tempOut(t, int64(len(disk)))
	m := NewMap(int64(len(disk)))
	if err := newRescuer(f, out, m, 1).Run(); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(readAll(t, out), zeroBad(disk, bad)) {
		t.Fatal("every readable sector must be copied, and nothing else changed")
	}
	// the map's non-finished space is exactly the damaged sectors
	var want, got int64
	for _, b := range bad {
		lo := b.Pos / sector * sector
		hi := (b.Pos + b.Size + sector - 1) / sector * sector
		want += hi - lo
	}
	for _, b := range badBlocks(m) {
		if b.St != Bad {
			t.Fatalf("leftover work in the map: %c at %d+%d", b.St, b.Pos, b.Size)
		}
		got += b.Size
	}
	if got != want {
		t.Fatalf("bad bytes in map = %d, want %d", got, want)
	}
}

func TestLargeDamagedAreaIsSkippedNotHammered(t *testing.T) {
	disk := randomDisk(t, 8*1024*1024, 3)
	bad := []badRange{{2 * 1024 * 1024, 1024 * 1024}} // a whole megabyte dead
	f := &faultyReader{r: bytes.NewReader(disk), bad: bad}
	out := tempOut(t, int64(len(disk)))
	m := NewMap(int64(len(disk)))
	r := newRescuer(f, out, m, 0)
	if err := r.Run(); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(readAll(t, out), zeroBad(disk, bad)) {
		t.Fatal("good data around the dead area must all be copied")
	}
	if bb := badBlocks(m); len(bb) != 1 || bb[0].Pos != 2*1024*1024 || bb[0].Size != 1024*1024 {
		t.Fatalf("expected one bad block of exactly the dead area, got %+v", bb)
	}
	// reading every sector of the dead area would take 2048 reads; the first passes must not do that
	if f.failed > 2600 {
		t.Fatalf("too many failed reads: %d", f.failed)
	}
}

func TestRetryRecoversSectorsThatComeBack(t *testing.T) {
	disk := randomDisk(t, 2*1024*1024, 4)
	bad := []badRange{{100 * sector, 4 * sector}, {900 * sector, 2 * sector}}
	f := &faultyReader{r: bytes.NewReader(disk), bad: bad}
	out := tempOut(t, int64(len(disk)))
	m := NewMap(int64(len(disk)))
	if err := newRescuer(f, out, m, 0).Run(); err != nil {
		t.Fatal(err)
	}
	if m.Total(Bad) != 6*sector {
		t.Fatalf("expected 6 bad sectors, map says %d bytes", m.Total(Bad))
	}
	f.heal()                                               // the drive "cooled down"
	if err := newRescuer(f, out, m, 1).Run(); err != nil { // same map: continues
		t.Fatal(err)
	}
	if m.Unreadable() != 0 || !bytes.Equal(readAll(t, out), disk) {
		t.Fatal("retry should have recovered everything")
	}
}

func TestInterruptedRunResumesToTheSameResult(t *testing.T) {
	disk := randomDisk(t, 6*1024*1024, 5)
	bad := []badRange{{1 * 1024 * 1024, 20 * sector}, {4 * 1024 * 1024, 3 * sector}}
	want := zeroBad(disk, bad)

	out := tempOut(t, int64(len(disk)))
	m := NewMap(int64(len(disk)))
	ctx, cancel := context.WithCancel(context.Background())
	stopper := &countdownReader{r: &faultyReader{r: bytes.NewReader(disk), bad: bad}, left: 40, cancel: cancel}
	r := newRescuer(stopper, out, m, 1)
	r.Ctx = ctx
	if err := r.Run(); err != ErrInterrupted {
		t.Fatalf("expected an interruption, got %v", err)
	}
	if m.Total(Finished) == 0 || m.Total(Finished) == m.Size {
		t.Fatal("the stop should have happened part-way")
	}
	// write the map to text and read it back, as the real tool does between runs
	var buf bytes.Buffer
	if err := m.Write(&buf, "test"); err != nil {
		t.Fatal(err)
	}
	m2, err := ReadMap(&buf, m.Size)
	if err != nil {
		t.Fatal(err)
	}
	if err := newRescuer(&faultyReader{r: bytes.NewReader(disk), bad: bad}, out, m2, 1).Run(); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(readAll(t, out), want) {
		t.Fatal("resumed result differs from an uninterrupted run")
	}
}

type countdownReader struct {
	r interface {
		ReadAt([]byte, int64) (int, error)
	}
	left   int
	cancel context.CancelFunc
}

func (c *countdownReader) ReadAt(p []byte, off int64) (int, error) {
	if c.left--; c.left == 0 {
		c.cancel()
	}
	return c.r.ReadAt(p, off)
}

func TestRescueNeverWritesToTheSource(t *testing.T) {
	// the Rescuer only has a ReaderAt for the source: it cannot write. This documents that
	// the source type has no write method.
	var _ interface {
		ReadAt([]byte, int64) (int, error)
	} = (*faultyReader)(nil)
	if _, ok := interface{}(bytes.NewReader(nil)).(interface {
		WriteAt([]byte, int64) (int, error)
	}); ok {
		t.Fatal("test source should not be writable")
	}
}

// -- the command line ---------------------------------------------------------------------------------------

func writeFile(t *testing.T, name string, data []byte) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(p, data, 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestCommandLineEndToEnd(t *testing.T) {
	disk := randomDisk(t, 3*1024*1024, 6)
	src := writeFile(t, "disk.raw", disk)
	out := filepath.Join(t.TempDir(), "copy.img")
	var so, se bytes.Buffer
	code := run([]string{src, out, "--hash", "--block-size", "64K", "--simulate-bad", "1M+2K"}, &so, &se)
	if code != 2 {
		t.Fatalf("exit code %d, want 2 (finished with unreadable areas)\n%s\n%s", code, so.String(), se.String())
	}
	got, _ := os.ReadFile(out)
	bad := []badRange{{1024 * 1024, 2048}}
	if !bytes.Equal(got, zeroBad(disk, bad)) {
		t.Fatal("image wrong")
	}
	mapText, err := os.ReadFile(out + ".map")
	if err != nil || !strings.Contains(string(mapText), "0x00100000  0x00000800  -") {
		t.Fatalf("map should list the bad sectors:\n%s", mapText)
	}
	sum, err := os.ReadFile(out + ".sha256")
	if err != nil || len(strings.Fields(string(sum))[0]) != 64 {
		t.Fatalf("missing hash file: %v", err)
	}
	if !strings.Contains(so.String(), "Unreadable: 2.0 KiB") {
		t.Fatalf("summary should mention the unreadable amount:\n%s", so.String())
	}
	// a second run with the map continues instead of refusing
	so.Reset()
	if code := run([]string{src, out, "--block-size", "64K"}, &so, &se); code != 0 {
		t.Fatalf("second run on a healthy source should heal everything, exit %d\n%s", code, so.String())
	}
	healed, _ := os.ReadFile(out)
	if !bytes.Equal(healed, disk) {
		t.Fatal("the retry pass should have copied the previously failed sectors")
	}
}

func TestCommandLineSafetyChecks(t *testing.T) {
	disk := randomDisk(t, 64*1024, 7)
	src := writeFile(t, "disk.raw", disk)
	var so, se bytes.Buffer
	if code := run([]string{src, src}, &so, &se); code != 1 || !strings.Contains(se.String(), "same file") {
		t.Fatalf("must refuse to write onto the source: %d %s", code, se.String())
	}
	se.Reset()
	if code := run([]string{src, "/dev/sdz"}, &so, &se); code != 1 || !strings.Contains(se.String(), "never a drive") {
		t.Fatalf("must refuse a drive as output: %d %s", code, se.String())
	}
	existing := writeFile(t, "old.img", []byte("precious"))
	se.Reset()
	if code := run([]string{src, existing}, &so, &se); code != 1 || !strings.Contains(se.String(), "--force") {
		t.Fatalf("must not overwrite an existing image silently: %d %s", code, se.String())
	}
	if b, _ := os.ReadFile(existing); string(b) != "precious" {
		t.Fatal("existing file was modified")
	}
	// the source is untouched after a full run
	out := filepath.Join(t.TempDir(), "o.img")
	run([]string{src, out}, &so, &se)
	if b, _ := os.ReadFile(src); !bytes.Equal(b, disk) {
		t.Fatal("the source changed")
	}
}

func TestFlagsMayFollowTheFileNames(t *testing.T) {
	src := writeFile(t, "disk.raw", randomDisk(t, 64*1024, 8))
	out := filepath.Join(t.TempDir(), "o.img")
	var so, se bytes.Buffer
	if code := run([]string{src, out, "--hash"}, &so, &se); code != 0 {
		t.Fatalf("exit %d: %s", code, se.String())
	}
	if _, err := os.Stat(out + ".sha256"); err != nil {
		t.Fatal("--hash after the file names was ignored")
	}
}
