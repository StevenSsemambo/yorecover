//go:build windows

package main

import (
	"fmt"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

const (
	ioctlStorageQueryProperty = 0x002D1400
	ioctlDiskGetLengthInfo    = 0x0007405C
	ioctlDiskGetGeometryEx    = 0x000700A0
	ioctlDiskGetLayoutEx      = 0x00070050
	ioctlVolumeDiskExtents    = 0x00560000

	maxDisks      = 64
	diskTimeout   = 8 * time.Second // one drive that does not answer must not hold up the others
	volumeTimeout = 5 * time.Second // label and free space read the file system, which a damaged drive can stall on
)

var (
	kernel32            = syscall.NewLazyDLL("kernel32.dll")
	procDeviceIoControl = kernel32.NewProc("DeviceIoControl")
	procGetLogicalDrive = kernel32.NewProc("GetLogicalDrives")
	procGetDriveType    = kernel32.NewProc("GetDriveTypeW")
	procGetVolInfo      = kernel32.NewProc("GetVolumeInformationW")
	procGetDiskFree     = kernel32.NewProc("GetDiskFreeSpaceExW")
)

// open with no access rights: enough to ask the driver most questions, and it needs no administrator rights.
func openDevice(path string) (syscall.Handle, error) { return openDeviceAccess(path, 0) }

func openDeviceAccess(path string, access uint32) (syscall.Handle, error) {
	p, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return syscall.InvalidHandle, err
	}
	return syscall.CreateFile(p, access, syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE, nil, syscall.OPEN_EXISTING, 0, 0)
}

func ioctl(h syscall.Handle, code uint32, in []byte, outSize int) ([]byte, error) {
	out := make([]byte, outSize)
	var got uint32
	var inPtr unsafe.Pointer
	if len(in) > 0 {
		inPtr = unsafe.Pointer(&in[0])
	}
	r, _, e := procDeviceIoControl.Call(uintptr(h), uintptr(code), uintptr(inPtr), uintptr(len(in)), uintptr(unsafe.Pointer(&out[0])), uintptr(outSize), uintptr(unsafe.Pointer(&got)), 0)
	if r == 0 {
		return nil, e
	}
	return out[:got], nil
}

// withTimeout runs f and gives up waiting after d. A call stuck inside a driver cannot be cancelled, so it is left
// behind; the program exits as soon as the answers are collected.
func withTimeout(d time.Duration, f func()) bool {
	done := make(chan struct{})
	go func() { defer close(done); f() }()
	select {
	case <-done:
		return true
	case <-time.After(d):
		return false
	}
}

func queryDisk(n int) (*diskOut, string) {
	h, err := openDevice(fmt.Sprintf(`\\.\PhysicalDrive%d`, n))
	if err != nil {
		if errno, ok := err.(syscall.Errno); ok && (errno == syscall.ERROR_FILE_NOT_FOUND || errno == syscall.ERROR_PATH_NOT_FOUND) {
			return nil, "" // no such disk number
		}
		return nil, fmt.Sprintf("PhysicalDrive%d could not be opened: %v", n, err)
	}
	defer syscall.CloseHandle(h)
	d := &diskOut{DeviceID: fmt.Sprintf(`\\.\PHYSICALDRIVE%d`, n), Index: n, Letters: []string{}, Partitions: []partOut{}}

	q := make([]byte, 12) // STORAGE_PROPERTY_QUERY: StorageDeviceProperty, PropertyStandardQuery
	desc, err := ioctl(h, ioctlStorageQueryProperty, q, 1024)
	if err != nil {
		return nil, fmt.Sprintf("PhysicalDrive%d: the drive did not describe itself: %v", n, err)
	}
	info, _ := parseDescriptor(desc)
	d.Model = strings.TrimSpace(info.Vendor + " " + info.Product)
	d.InterfaceType = busName(info.Bus)
	if info.Removable || info.Bus == busSd || info.Bus == busMmc {
		d.MediaType = "Removable Media"
	} else {
		d.MediaType = "Fixed hard disk media"
	}

	// The size. The geometry answer needs no rights to the drive, so it works for anyone. The exact length needs read
	// access (the app runs as administrator, so it has it) and is used when it can be had.
	d.BytesPerSector = 512
	var size int64
	if geo, err := ioctl(h, ioctlDiskGetGeometryEx, nil, 256); err == nil {
		if s := parseGeometrySector(geo); s >= 512 {
			d.BytesPerSector = s
		}
		size = parseGeometryDiskSize(geo)
	}
	if hr, err := openDeviceAccess(fmt.Sprintf(`\\.\PhysicalDrive%d`, n), syscall.GENERIC_READ); err == nil {
		if length, err := ioctl(hr, ioctlDiskGetLengthInfo, nil, 8); err == nil && len(length) >= 8 {
			size = int64(le.Uint64(length))
		}
		syscall.CloseHandle(hr)
	}
	if size <= 0 {
		return nil, fmt.Sprintf("PhysicalDrive%d: its size could not be read (the drive may have no media or may not be answering)", n)
	}
	d.Size = strconv.FormatInt(size, 10)
	if lay, err := ioctl(h, ioctlDiskGetLayoutEx, nil, 64*1024); err == nil {
		for i, p := range parseLayout(lay) {
			d.Partitions = append(d.Partitions, partOut{Index: i, Start: strconv.FormatInt(p.Start, 10), Size: strconv.FormatInt(p.Size, 10)})
		}
	} else {
		d.PartError = "the partition table could not be read"
	}
	return d, ""
}

type volume struct {
	letter string
	disk   uint32
	start  int64
	size   int64
	label  string
	fs     string
	free   string
	err    string
}

func queryVolume(letter string) (*volume, string) {
	h, err := openDevice(`\\.\` + letter)
	if err != nil {
		return nil, ""
	}
	defer syscall.CloseHandle(h)
	ext, err := ioctl(h, ioctlVolumeDiskExtents, nil, 4096)
	ex := parseExtents(ext)
	if err != nil || len(ex) == 0 {
		return nil, ""
	}
	v := &volume{letter: letter, disk: ex[0].Disk, start: ex[0].Start, size: ex[0].Size}
	root, _ := syscall.UTF16PtrFromString(letter + `\`)
	ok := withTimeout(volumeTimeout, func() {
		name := make([]uint16, 261)
		fsn := make([]uint16, 261)
		r, _, _ := procGetVolInfo.Call(uintptr(unsafe.Pointer(root)), uintptr(unsafe.Pointer(&name[0])), 261, 0, 0, 0, uintptr(unsafe.Pointer(&fsn[0])), 261)
		if r != 0 {
			v.label, v.fs = syscall.UTF16ToString(name), syscall.UTF16ToString(fsn)
		}
		var free, total, totalFree uint64
		if r, _, _ := procGetDiskFree.Call(uintptr(unsafe.Pointer(root)), uintptr(unsafe.Pointer(&free)), uintptr(unsafe.Pointer(&total)), uintptr(unsafe.Pointer(&totalFree))); r != 0 {
			v.free = strconv.FormatUint(free, 10)
		}
	})
	if !ok {
		v.err = letter + " did not answer when asked for its name and free space"
	}
	return v, ""
}

func listAll() result {
	var res result
	var mu sync.Mutex
	var wg sync.WaitGroup
	disks := map[int]*diskOut{}

	for n := 0; n < maxDisks; n++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			var d *diskOut
			var warn string
			if !withTimeout(diskTimeout, func() { d, warn = queryDisk(n) }) {
				mu.Lock()
				res.Warnings = append(res.Warnings, fmt.Sprintf("PhysicalDrive%d did not answer within %d seconds and was left out", n, int(diskTimeout.Seconds())))
				mu.Unlock()
				return
			}
			mu.Lock()
			defer mu.Unlock()
			if warn != "" {
				res.Warnings = append(res.Warnings, warn)
			}
			if d != nil {
				disks[n] = d
			}
		}(n)
	}

	var vols []*volume
	mask, _, _ := procGetLogicalDrive.Call()
	for i := 0; i < 26; i++ {
		if mask&(1<<uint(i)) == 0 {
			continue
		}
		letter := string(rune('A'+i)) + ":"
		root, _ := syscall.UTF16PtrFromString(letter + `\`)
		if t, _, _ := procGetDriveType.Call(uintptr(unsafe.Pointer(root))); t != 2 && t != 3 { // removable or fixed only
			continue
		}
		wg.Add(1)
		go func(letter string) {
			defer wg.Done()
			var v *volume
			if !withTimeout(diskTimeout, func() { v, _ = queryVolume(letter) }) {
				mu.Lock()
				res.Warnings = append(res.Warnings, letter+" did not answer and was left out")
				mu.Unlock()
				return
			}
			if v != nil {
				mu.Lock()
				vols = append(vols, v)
				mu.Unlock()
			}
		}(letter)
	}
	wg.Wait()

	mu.Lock()
	defer mu.Unlock()
	for _, v := range vols {
		d := disks[int(v.disk)]
		if d == nil {
			continue
		}
		d.Letters = append(d.Letters, v.letter)
		if v.err != "" {
			d.LabelError = v.err
		}
		matched := false
		for i := range d.Partitions {
			if d.Partitions[i].Start == strconv.FormatInt(v.start, 10) {
				d.Partitions[i].Letter, d.Partitions[i].Label, d.Partitions[i].FS, d.Partitions[i].Free = v.letter, v.label, v.fs, v.free
				matched = true
			}
		}
		if !matched { // a disk with no partition table (the file system starts at sector 0), or a table we could not read
			d.Partitions = append(d.Partitions, partOut{Index: len(d.Partitions), Start: strconv.FormatInt(v.start, 10), Size: strconv.FormatInt(v.size, 10), Letter: v.letter, Label: v.label, FS: v.fs, Free: v.free})
		}
	}
	for _, d := range disks {
		res.Disks = append(res.Disks, *d)
	}
	return res
}
