//go:build windows

package main

import (
	"fmt"
	"os"
	"regexp"
	"strings"
	"syscall"
	"unsafe"
)

const (
	ioctlDiskGetLengthInfo   = 0x0007405C
	ioctlDiskGetDriveGeomtry = 0x00070000
)

var driveLetter = regexp.MustCompile(`^[A-Za-z]:\\?$`)

// "E:" -> \\.\E:  and  1 -> \\.\PhysicalDrive1
func normalizeSource(p string) string {
	if driveLetter.MatchString(p) {
		return `\\.\` + strings.TrimSuffix(p, `\`)
	}
	if regexp.MustCompile(`^\d+$`).MatchString(p) {
		return `\\.\PhysicalDrive` + p
	}
	return p
}

func openSource(path string, direct bool) (*Source, error) {
	if direct {
		return nil, fmt.Errorf("--direct is only available on Linux")
	}
	p := normalizeSource(path)
	if !strings.HasPrefix(p, `\\.\`) {
		f, err := os.Open(p)
		if err != nil {
			return nil, err
		}
		st, err := f.Stat()
		if err != nil {
			f.Close()
			return nil, err
		}
		return &Source{R: f, Size: st.Size(), Sector: 512, Name: p, Close: f.Close}, nil
	}
	h, err := syscall.CreateFile(syscall.StringToUTF16Ptr(p), syscall.GENERIC_READ,
		syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE, nil, syscall.OPEN_EXISTING, 0, 0)
	if err != nil {
		return nil, fmt.Errorf("cannot open %s: %v\n  Run YoImage as Administrator (right-click, Run as administrator)", p, err)
	}
	var length int64
	var ret uint32
	if err := syscall.DeviceIoControl(h, ioctlDiskGetLengthInfo, nil, 0, (*byte)(unsafe.Pointer(&length)), 8, &ret, nil); err != nil {
		syscall.CloseHandle(h)
		return nil, fmt.Errorf("cannot get the size of %s: %v", p, err)
	}
	sector := int64(512)
	geo := make([]byte, 64)
	if err := syscall.DeviceIoControl(h, ioctlDiskGetDriveGeomtry, nil, 0, &geo[0], uint32(len(geo)), &ret, nil); err == nil {
		if bps := *(*uint32)(unsafe.Pointer(&geo[20])); bps > 0 {
			sector = int64(bps)
		}
	}
	f := os.NewFile(uintptr(h), p)
	return &Source{R: f, Size: length, Sector: sector, Name: p, Close: f.Close}, nil
}

func listDrives() error {
	fmt.Println("Drives found (needs Administrator):")
	found := false
	for i := 0; i < 32; i++ {
		p := fmt.Sprintf(`\\.\PhysicalDrive%d`, i)
		h, err := syscall.CreateFile(syscall.StringToUTF16Ptr(p), syscall.GENERIC_READ,
			syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE, nil, syscall.OPEN_EXISTING, 0, 0)
		if err != nil {
			continue
		}
		var length int64
		var ret uint32
		_ = syscall.DeviceIoControl(h, ioctlDiskGetLengthInfo, nil, 0, (*byte)(unsafe.Pointer(&length)), 8, &ret, nil)
		syscall.CloseHandle(h)
		fmt.Printf("  %d   %s   (%s)\n", i, humanBytes(length), p)
		found = true
	}
	if !found {
		fmt.Println("  none opened. Run YoImage as Administrator.")
	}
	fmt.Println("\nUse the number (like 1) for a whole drive, or a drive letter (like E:) for one volume.")
	return nil
}
