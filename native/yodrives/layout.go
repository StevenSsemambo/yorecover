package main

// Reading the byte layouts Windows returns from DeviceIoControl. These functions are pure (bytes in, values out) so
// they are tested on any computer; drives_windows.go makes the real calls, and CI checks the results against
// Get-Disk and Get-Partition on a real Windows machine.

import (
	"encoding/binary"
	"strings"
)

var le = binary.LittleEndian

// Bus types (STORAGE_BUS_TYPE).
const (
	busAta  = 3
	busUsb  = 7
	busSata = 11
	busSd   = 12
	busMmc  = 13
	busNvme = 17
)

func busName(b uint32) string {
	switch b {
	case 1:
		return "SCSI"
	case busAta:
		return "ATA"
	case busUsb:
		return "USB"
	case 8:
		return "RAID"
	case 9:
		return "iSCSI"
	case 10:
		return "SAS"
	case busSata:
		return "SATA"
	case busSd:
		return "SD"
	case busMmc:
		return "MMC"
	case 15:
		return "Virtual"
	case busNvme:
		return "NVMe"
	}
	return "Unknown"
}

// STORAGE_DEVICE_DESCRIPTOR: removable flag, bus type and the vendor / product text.
type descriptor struct {
	Removable bool
	Bus       uint32
	Vendor    string
	Product   string
}

func cstring(b []byte, off uint32) string {
	if off == 0 || int(off) >= len(b) {
		return ""
	}
	end := int(off)
	for end < len(b) && b[end] != 0 {
		end++
	}
	return strings.TrimSpace(string(b[off:end]))
}

func parseDescriptor(b []byte) (descriptor, bool) {
	if len(b) < 36 {
		return descriptor{}, false
	}
	return descriptor{
		Removable: b[10] != 0,
		Bus:       le.Uint32(b[28:]),
		Vendor:    cstring(b, le.Uint32(b[12:])),
		Product:   cstring(b, le.Uint32(b[16:])),
	}, true
}

// One partition from DRIVE_LAYOUT_INFORMATION_EX.
type part struct {
	Number uint32
	Start  int64
	Size   int64
}

const (
	layoutHeader = 48  // PartitionStyle, PartitionCount, and the 40-byte MBR/GPT union
	partEntry    = 144 // sizeof(PARTITION_INFORMATION_EX) on 64-bit Windows
)

func parseLayout(b []byte) []part {
	if len(b) < layoutHeader {
		return nil
	}
	n := int(le.Uint32(b[4:]))
	var out []part
	for i := 0; i < n; i++ {
		o := layoutHeader + i*partEntry
		if o+partEntry > len(b) {
			break
		}
		num := le.Uint32(b[o+24:])
		size := int64(le.Uint64(b[o+16:]))
		if num == 0 || size <= 0 { // unused slot of an MBR table
			continue
		}
		out = append(out, part{Number: num, Start: int64(le.Uint64(b[o+8:])), Size: size})
	}
	return out
}

// One extent from VOLUME_DISK_EXTENTS: where a drive letter lives.
type extent struct {
	Disk  uint32
	Start int64
	Size  int64
}

func parseExtents(b []byte) []extent {
	if len(b) < 8 {
		return nil
	}
	n := int(le.Uint32(b))
	var out []extent
	for i := 0; i < n; i++ {
		o := 8 + i*24
		if o+24 > len(b) {
			break
		}
		out = append(out, extent{Disk: le.Uint32(b[o:]), Start: int64(le.Uint64(b[o+8:])), Size: int64(le.Uint64(b[o+16:]))})
	}
	return out
}

func parseGeometrySector(b []byte) uint32 {
	if len(b) < 24 {
		return 0
	}
	return le.Uint32(b[20:])
}

// DISK_GEOMETRY_EX.DiskSize: the size of the disk in bytes. Asking for it needs no access rights to the drive.
func parseGeometryDiskSize(b []byte) int64 {
	if len(b) < 32 {
		return 0
	}
	return int64(le.Uint64(b[24:]))
}
