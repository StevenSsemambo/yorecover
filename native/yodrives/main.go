// yodrives lists the physical drives on a Windows computer by asking the storage drivers directly.
//
// YoRecover used to ask Windows through PowerShell and WMI, which is slow to start, can be blocked by antivirus
// software and can hang for minutes when a damaged flash disk is plugged in. This program does not use either:
// it opens each \\.\PhysicalDriveN and asks a handful of questions that Windows answers in milliseconds, each with
// its own time limit. A drive that does not answer is reported as such and the others are still listed.
//
// Output (stdout): one JSON object { "disks": [...], "warnings": [...] } in the shape drives.cjs already reads.
// It only reads information. It never reads the contents of a drive and never writes.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"sort"
)

type partOut struct {
	Index  int    `json:"Index"`
	Start  string `json:"Start"`
	Size   string `json:"Size"`
	Letter string `json:"Letter,omitempty"`
	Label  string `json:"Label,omitempty"`
	FS     string `json:"FS,omitempty"`
	Free   string `json:"Free,omitempty"`
}

type diskOut struct {
	DeviceID       string    `json:"DeviceID"`
	Index          int       `json:"Index"`
	Model          string    `json:"Model"`
	Size           string    `json:"Size"`
	BytesPerSector uint32    `json:"BytesPerSector"`
	MediaType      string    `json:"MediaType"`
	InterfaceType  string    `json:"InterfaceType"`
	PNPDeviceID    string    `json:"PNPDeviceID"`
	Letters        []string  `json:"Letters"`
	Partitions     []partOut `json:"Partitions"`
	LabelError     string    `json:"LabelError,omitempty"`
	PartError      string    `json:"PartError,omitempty"`
}

type result struct {
	Disks    []diskOut `json:"disks"`
	Warnings []string  `json:"warnings"`
}

func main() {
	res := listAll()
	sort.Slice(res.Disks, func(i, j int) bool { return res.Disks[i].Index < res.Disks[j].Index })
	if res.Disks == nil {
		res.Disks = []diskOut{}
	}
	if res.Warnings == nil {
		res.Warnings = []string{}
	}
	if err := json.NewEncoder(os.Stdout).Encode(res); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
