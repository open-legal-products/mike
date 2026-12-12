// pg_ctl starts PostgreSQL with a restricted token on Windows, including when
// the installer or test runner is elevated. It normally exits and leaves the
// server running. Keep it in a job owned by this supervisor instead, so even
// a hard exit of the Electron parent cannot orphan the database.
package main

import (
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

func main() {
	if len(os.Args) != 2 || os.Getenv("PGDATA") == "" {
		log.Fatal("expected a port and PGDATA")
	}
	port, err := strconv.ParseUint(os.Args[1], 10, 16)
	if err != nil || port == 0 {
		log.Fatal("invalid database port")
	}
	binary, err := os.Executable()
	if err != nil {
		log.Fatal(err)
	}

	// The non-inheritable job handle closes when this process exits. Attach
	// before launching pg_ctl so its descendants are in the job from birth.
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		log.Fatal(err)
	}
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		log.Fatal(err)
	}
	if err := windows.AssignProcessToJobObject(job, windows.CurrentProcess()); err != nil {
		log.Fatal(err)
	}

	ctl := func(args ...string) {
		cmd := exec.Command(filepath.Join(filepath.Dir(binary), "pg_ctl.exe"), args...)
		cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
		if err := cmd.Run(); err != nil {
			// Preserve native status codes such as STATUS_DLL_NOT_FOUND.
			if exit, ok := err.(*exec.ExitError); ok {
				os.Exit(exit.ExitCode())
			}
			log.Fatal(err)
		}
	}
	// pg_ctl puts its options through cmd.exe. Keep the profile path in
	// PGDATA and pass only a validated port on the command line.
	ctl("start", "-w", "-o", "-h 127.0.0.1 -p "+strconv.FormatUint(port, 10))
	pidFile, err := os.ReadFile(filepath.Join(os.Getenv("PGDATA"), "postmaster.pid"))
	if err != nil {
		log.Fatal(err)
	}
	first, _, _ := strings.Cut(string(pidFile), "\n")
	pid, err := strconv.ParseUint(strings.TrimSpace(first), 10, 32)
	if err != nil {
		log.Fatal(err)
	}
	server, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		log.Fatal(err)
	}
	defer windows.CloseHandle(server)

	// Closing stdin requests a fast, clean shutdown. Wait for the actual
	// postmaster to exit, even when it fails before shutdown is requested.
	go func() {
		_, _ = os.Stdin.Read(make([]byte, 1))
		ctl("stop", "-m", "fast", "-W")
	}()
	if _, err := windows.WaitForSingleObject(server, windows.INFINITE); err != nil {
		log.Fatal(err)
	}
}
