//go:build darwin

package main

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"unsafe"
)

const (
	dkiocGetBlockSize  = 0x40046418
	dkiocGetBlockCount = 0x40086419
)

func openSource(path string, direct bool) (*Source, error) {
	if direct {
		return nil, fmt.Errorf("--direct is only available on Linux")
	}
	// /dev/diskN is buffered and slow; the raw device /dev/rdiskN is what imaging needs
	if strings.HasPrefix(path, "/dev/disk") {
		path = "/dev/r" + strings.TrimPrefix(path, "/dev/")
	}
	f, err := os.Open(path)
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
	if st.Mode()&os.ModeCharDevice != 0 {
		var bs uint32
		var bc uint64
		if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), dkiocGetBlockSize, uintptr(unsafe.Pointer(&bs))); e == 0 && bs > 0 {
			sector = int64(bs)
		}
		if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), dkiocGetBlockCount, uintptr(unsafe.Pointer(&bc))); e == 0 {
			size = int64(bc) * sector
		}
	}
	return &Source{R: f, Size: size, Sector: sector, Name: path, Close: f.Close}, nil
}

func listDrives() error {
	out, err := exec.Command("diskutil", "list", "external", "physical").CombinedOutput()
	fmt.Print(string(out))
	fmt.Println("\nUse the identifier of the whole disk (like /dev/disk4).")
	return err
}
