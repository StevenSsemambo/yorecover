package main

import (
	"encoding/binary"
	"testing"
)

func TestParseDescriptor(t *testing.T) {
	b := make([]byte, 128)
	b[10] = 1                    // RemovableMedia
	le.PutUint32(b[12:], 36)     // vendor offset
	le.PutUint32(b[16:], 44)     // product offset
	le.PutUint32(b[28:], busUsb) // bus type
	copy(b[36:], "SanDisk\x00")
	copy(b[44:], "Ultra Fit  \x00")
	d, ok := parseDescriptor(b)
	if !ok || !d.Removable || d.Bus != busUsb || d.Vendor != "SanDisk" || d.Product != "Ultra Fit" {
		t.Fatalf("got %+v ok=%v", d, ok)
	}
	if busName(d.Bus) != "USB" || busName(busSd) != "SD" || busName(busNvme) != "NVMe" {
		t.Fatal("bus names")
	}
	if _, ok := parseDescriptor(b[:10]); ok {
		t.Fatal("a short answer must be refused")
	}
	// offsets past the end or zero give empty text, not a crash
	le.PutUint32(b[12:], 9999)
	if d, _ := parseDescriptor(b); d.Vendor != "" {
		t.Fatal("bad offset")
	}
}

func layoutBytes(parts [][3]int64) []byte {
	b := make([]byte, layoutHeader+len(parts)*partEntry)
	binary.LittleEndian.PutUint32(b[4:], uint32(len(parts)))
	for i, p := range parts {
		o := layoutHeader + i*partEntry
		binary.LittleEndian.PutUint64(b[o+8:], uint64(p[1]))
		binary.LittleEndian.PutUint64(b[o+16:], uint64(p[2]))
		binary.LittleEndian.PutUint32(b[o+24:], uint32(p[0]))
	}
	return b
}

func TestParseLayout(t *testing.T) {
	// slot 0 of the MBR table is unused (number 0), slot 1 and 2 hold partitions
	got := parseLayout(layoutBytes([][3]int64{{0, 0, 0}, {1, 1048576, 8 << 30}, {2, 1048576 + 8<<30, 1 << 30}}))
	if len(got) != 2 || got[0].Start != 1048576 || got[0].Size != 8<<30 || got[1].Number != 2 {
		t.Fatalf("%+v", got)
	}
	if parseLayout(nil) != nil || parseLayout(make([]byte, 10)) != nil {
		t.Fatal("too short")
	}
	// a count larger than the data is cut at the data
	b := layoutBytes([][3]int64{{1, 512, 1024}})
	binary.LittleEndian.PutUint32(b[4:], 99)
	if len(parseLayout(b)) != 1 {
		t.Fatal("count past the end")
	}
}

func TestParseExtents(t *testing.T) {
	b := make([]byte, 8+24)
	binary.LittleEndian.PutUint32(b, 1)
	binary.LittleEndian.PutUint32(b[8:], 3)
	binary.LittleEndian.PutUint64(b[16:], 1048576)
	binary.LittleEndian.PutUint64(b[24:], 4<<30)
	e := parseExtents(b)
	if len(e) != 1 || e[0].Disk != 3 || e[0].Start != 1048576 || e[0].Size != 4<<30 {
		t.Fatalf("%+v", e)
	}
	if len(parseExtents(nil)) != 0 {
		t.Fatal("empty")
	}
}

func TestGeometrySector(t *testing.T) {
	b := make([]byte, 64)
	binary.LittleEndian.PutUint32(b[20:], 4096)
	binary.LittleEndian.PutUint64(b[24:], 15376318464)
	if parseGeometrySector(b) != 4096 || parseGeometrySector(b[:5]) != 0 {
		t.Fatal("sector size")
	}
	if parseGeometryDiskSize(b) != 15376318464 || parseGeometryDiskSize(b[:20]) != 0 {
		t.Fatal("disk size")
	}
}
