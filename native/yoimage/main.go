// YoImage copies a failing drive, flash disk or memory card into an image file, reading the
// healthy parts first and approaching damaged parts carefully, so that as much as possible is
// saved. It never writes to the drive it reads. Open the image in YoRecover afterwards.
package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

var version = "1.0.0"

func main() { os.Exit(run(os.Args[1:], os.Stdout, os.Stderr)) }

func usage(w io.Writer) {
	fmt.Fprintf(w, `YoImage %s - copy a failing drive into an image file, safely.

Usage:
  yoimage [options] SOURCE OUTPUT.img
  yoimage --list

SOURCE is the drive: /dev/sdb (Linux), /dev/disk4 (Mac), 1 or E: (Windows).
Run it again with the same arguments to continue after a stop.

Options:
  --retries N        extra attempts on sectors that still fail (default 1)
  --map FILE         progress map (default OUTPUT.img.map); also read by YoRecover
  --hash             write OUTPUT.img.sha256 when finished
  --block-size SIZE  first-pass read size (default 1M)
  --sector-size N    bytes per sector (default: detected, else 512)
  --min-skip SIZE    after a read error, skip this much (default 64K)
  --max-skip SIZE    ...doubling up to this much (default 64M)
  --direct           Linux: bypass the system cache for exact error reporting
  --force            overwrite an existing image that has no map
  --list             show the drives this computer can see
  --simulate-bad R   TEST MODE: pretend ranges are unreadable, e.g. 1M+64K,9M+4K
`, version)
}

func run(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("yoimage", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	mapPath := fs.String("map", "", "")
	retries := fs.Int("retries", 1, "")
	blockStr := fs.String("block-size", "1M", "")
	sectorStr := fs.String("sector-size", "", "")
	minSkipStr := fs.String("min-skip", "64K", "")
	maxSkipStr := fs.String("max-skip", "64M", "")
	direct := fs.Bool("direct", false, "")
	doHash := fs.Bool("hash", false, "")
	list := fs.Bool("list", false, "")
	force := fs.Bool("force", false, "")
	help := fs.Bool("help", false, "")
	simBad := fs.String("simulate-bad", "", "")

	var pos []string
	rest := args
	for {
		if err := fs.Parse(rest); err != nil {
			fmt.Fprintf(stderr, "yoimage: %v\n\n", err)
			usage(stderr)
			return 1
		}
		if fs.NArg() == 0 {
			break
		}
		pos = append(pos, fs.Arg(0)) // flags may come after the file names
		rest = fs.Args()[1:]
	}
	if *help {
		usage(stdout)
		return 0
	}
	if *list {
		if err := listDrives(); err != nil {
			fmt.Fprintf(stderr, "yoimage: %v\n", err)
			return 1
		}
		return 0
	}
	if len(pos) != 2 {
		usage(stderr)
		return 1
	}
	fail := func(format string, a ...any) int {
		fmt.Fprintf(stderr, "yoimage: "+format+"\n", a...)
		return 1
	}
	srcPath, outPath := pos[0], pos[1]

	if strings.HasPrefix(outPath, "/dev/") || strings.HasPrefix(outPath, `\\.\`) {
		return fail("the output must be a file, never a drive: %s", outPath)
	}
	src, err := openSource(srcPath, *direct)
	if err != nil {
		return fail("%v", err)
	}
	defer src.Close()
	if src.Size <= 0 {
		return fail("could not work out the size of %s", srcPath)
	}
	if a, e1 := os.Stat(srcPath); e1 == nil {
		if b, e2 := os.Stat(outPath); e2 == nil && os.SameFile(a, b) {
			return fail("the output and the source are the same file")
		}
	}

	sector := src.Sector
	if *sectorStr != "" {
		n, err := parseSize(*sectorStr)
		if err != nil || n < 512 || n&(n-1) != 0 {
			return fail("--sector-size must be 512, 1024, 2048 or 4096")
		}
		sector = n
	}
	block, e1 := parseSize(*blockStr)
	minSkip, e2 := parseSize(*minSkipStr)
	maxSkip, e3 := parseSize(*maxSkipStr)
	if e1 != nil || e2 != nil || e3 != nil || block <= 0 {
		return fail("a size option is not valid")
	}
	round := func(n int64) int64 { return (n + sector - 1) / sector * sector }
	block, minSkip, maxSkip = round(block), round(minSkip), round(maxSkip)

	mp := *mapPath
	if mp == "" {
		mp = outPath + ".map"
	}
	_, outErr := os.Stat(outPath)
	outExists := outErr == nil
	var m *Map
	if f, err := os.Open(mp); err == nil {
		m, err = ReadMap(f, src.Size)
		f.Close()
		if err != nil {
			return fail("%s: %v", mp, err)
		}
		fmt.Fprintf(stderr, "Continuing from %s\n", mp)
	} else {
		if outExists && !*force {
			return fail("%s already exists and there is no map to continue from. Use --force to overwrite it", outPath)
		}
		m = NewMap(src.Size)
	}

	flags := os.O_RDWR | os.O_CREATE
	if outExists && !*force && m.Total(Finished) == 0 {
		flags |= os.O_TRUNC
	}
	out, err := os.OpenFile(outPath, flags, 0o644)
	if err != nil {
		return fail("cannot create %s: %v", outPath, err)
	}
	defer out.Close()
	if err := out.Truncate(src.Size); err != nil {
		return fail("cannot make room for %s: %v\n  If the drive holding the image uses FAT32, it cannot hold files over 4 GB: use a drive formatted NTFS or exFAT", humanBytes(src.Size), err)
	}

	cmdline := "yoimage " + strings.Join(args, " ")
	saveMap := func() error {
		tmp := mp + ".tmp"
		f, err := os.Create(tmp)
		if err != nil {
			return err
		}
		if err := m.Write(f, cmdline); err != nil {
			f.Close()
			return err
		}
		if err := f.Close(); err != nil {
			return err
		}
		return os.Rename(tmp, mp)
	}

	var reader io.ReaderAt = src.R
	var faulty *faultyReader
	if *simBad != "" {
		bad, err := parseBadRanges(*simBad)
		if err != nil {
			return fail("%v", err)
		}
		faulty = &faultyReader{r: src.R, bad: bad}
		reader = faulty
		fmt.Fprintln(stderr, "TEST MODE: some ranges are being treated as unreadable.")
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	fmt.Fprintf(stdout, "YoImage %s\n  Source: %s  (%s, %d-byte sectors)\n  Image:  %s\n  Map:    %s\n\n", version, src.Name, humanBytes(src.Size), sector, outPath, mp)

	tty := false
	if f, ok := stderr.(*os.File); ok {
		if st, err := f.Stat(); err == nil && st.Mode()&os.ModeCharDevice != 0 {
			tty = true
		}
	}
	lastLine := time.Time{}
	r := &Rescuer{
		Src: reader, Out: out, Map: m, Sector: sector, Block: block, MinSkip: minSkip, MaxSkip: maxSkip,
		Retries: *retries, SaveMap: saveMap, SaveEvery: 30 * time.Second, Ctx: ctx,
		OnProgress: func(p Progress) {
			line := fmt.Sprintf("%-22s %5.1f%% copied   unreadable/pending: %-11s %s/s",
				p.Phase, 100*float64(p.Rescued)/float64(p.Total), humanBytes(p.Bad+p.Pending), humanBytes(int64(p.BytesPerSecond)))
			if tty {
				fmt.Fprintf(stderr, "\r%-100s", line)
			} else if time.Since(lastLine) > 10*time.Second {
				fmt.Fprintln(stderr, line)
				lastLine = time.Now()
			}
		},
	}
	runErr := r.Run()
	if tty {
		fmt.Fprint(stderr, "\r"+strings.Repeat(" ", 100)+"\r")
	}
	if runErr == ErrInterrupted {
		fmt.Fprintf(stdout, "Stopped. Progress is saved in %s.\nRun the same command again to continue.\n", mp)
		return 130
	}
	if runErr != nil {
		_ = saveMap()
		return fail("%v", runErr)
	}

	bad := m.Unreadable()
	fmt.Fprintf(stdout, "Finished.\n  Copied:     %s of %s (%.2f%%)\n", humanBytes(m.Total(Finished)), humanBytes(m.Size), 100*float64(m.Total(Finished))/float64(m.Size))
	if bad == 0 {
		fmt.Fprintln(stdout, "  Every sector was read.")
	} else {
		fmt.Fprintf(stdout, "  Unreadable: %s. These parts of the image are filled with zeros:\n", humanBytes(bad))
		shown := 0
		for _, b := range m.Blocks {
			if b.St == Finished {
				continue
			}
			if shown++; shown > 20 {
				fmt.Fprintln(stdout, "    ... more in the map file")
				break
			}
			fmt.Fprintf(stdout, "    at %s, %s\n", humanBytes(b.Pos), humanBytes(b.Size))
		}
	}
	if *doHash {
		sum, err := hashFile(outPath)
		if err != nil {
			return fail("hashing the image: %v", err)
		}
		hp := outPath + ".sha256"
		if err := os.WriteFile(hp, []byte(sum+"  "+filepath.Base(outPath)+"\n"), 0o644); err != nil {
			return fail("%v", err)
		}
		fmt.Fprintf(stdout, "  SHA-256:    %s\n              (saved in %s)\n", sum, hp)
	}
	fmt.Fprintf(stdout, "\nNext: open %s in YoRecover", outPath)
	if bad > 0 {
		fmt.Fprintf(stdout, ", and load %s there, so it can tell you which files touch unreadable sectors", mp)
	}
	fmt.Fprintln(stdout, ".")
	_ = faulty
	if bad > 0 {
		return 2
	}
	return 0
}

func hashFile(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
