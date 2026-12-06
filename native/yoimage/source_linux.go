//go:build linux

package main

import (
	"fmt"
	"io"
	"os"
	"strings"
	"syscall"
	"unsafe"
)

const (
	blkGetSize64 = 0x80081272 // BLKGETSIZE64
	blkSSZGet    = 0x1268     // BLKSSZGET
)

func openSource(path string, direct bool) (*Source, error) {
	flags := os.O_RDONLY // the drive is only ever opened for reading
	if direct {
		flags |= syscall.O_DIRECT
	}
	f, err := os.OpenFile(path, flags, 0)
	if err != nil {
		if os.IsPermission(err) {
			return nil, fmt.Errorf("%v\n  Reading a drive needs administrator rights: try  sudo yoimage ...", err)
		}
		return nil, err
	}
	st, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, err
	}
	size, sector := st.Size(), int64(512)
	if st.Mode()&os.ModeDevice != 0 {
		var sz uint64
		if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), blkGetSize64, uintptr(unsafe.Pointer(&sz))); e == 0 {
			size = int64(sz)
		}
		var ss int32
		if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), blkSSZGet, uintptr(unsafe.Pointer(&ss))); e == 0 && ss > 0 {
			sector = int64(ss)
		}
	}
	var r io.ReaderAt = f
	if direct {
		r = &directReader{f: f, sector: sector}
	}
	return &Source{R: r, Size: size, Sector: sector, Name: path, Close: f.Close}, nil
}

// directReader reads with O_DIRECT, which needs memory aligned to 4096 and whole sectors.
type directReader struct {
	f      *os.File
	sector int64
	buf    []byte
}

func (d *directReader) ReadAt(p []byte, off int64) (int, error) {
	need := (int64(len(p)) + d.sector - 1) / d.sector * d.sector
	if int64(len(d.buf)) < need+4096 {
		d.buf = make([]byte, need+4096)
	}
	shift := (4096 - int(uintptr(unsafe.Pointer(&d.buf[0]))%4096)) % 4096
	aligned := d.buf[shift : shift+int(need)]
	n, err := d.f.ReadAt(aligned, off)
	if n > len(p) {
		n = len(p)
		if err == io.EOF {
			err = nil
		}
	}
	copy(p, aligned[:n])
	return n, err
}

func listDrives() error {
	entries, err := os.ReadDir("/sys/block")
	if err != nil {
		return err
	}
	fmt.Println("Drive            Size        Removable  Model")
	for _, e := range entries {
		n := e.Name()
		if strings.HasPrefix(n, "loop") || strings.HasPrefix(n, "ram") || strings.HasPrefix(n, "zram") || strings.HasPrefix(n, "dm-") {
			continue
		}
		rd := func(p string) string {
			b, _ := os.ReadFile("/sys/block/" + n + "/" + p)
			return strings.TrimSpace(string(b))
		}
		var sectors int64
		fmt.Sscan(rd("size"), &sectors)
		rem := "no"
		if rd("removable") == "1" {
			rem = "yes"
		}
		fmt.Printf("/dev/%-11s %-11s %-10s %s\n", n, humanBytes(sectors*512), rem, rd("device/model"))
	}
	fmt.Println("\nPick the whole drive (like /dev/sdb), not a partition (like /dev/sdb1), unless you only need one partition.")
	return nil
}
