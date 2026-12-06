//go:build !linux && !darwin && !windows

package main

import (
	"fmt"
	"os"
)

func openSource(path string, direct bool) (*Source, error) {
	if direct {
		return nil, fmt.Errorf("--direct is only available on Linux")
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	st, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, err
	}
	return &Source{R: f, Size: st.Size(), Sector: 512, Name: path, Close: f.Close}, nil
}

func listDrives() error {
	return fmt.Errorf("listing drives is not supported on this system; pass the device path")
}
