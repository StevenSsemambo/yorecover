//go:build !windows

package main

func listAll() result {
	return result{Warnings: []string{"yodrives only works on Windows"}}
}
