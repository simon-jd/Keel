package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"holdfast/runner/internal/domain"
	"holdfast/runner/internal/runner"
)

func closeIncident(e *runner.Engine, root, marker, operation, reason string) error {
	if !filepath.IsAbs(marker) || filepath.Dir(marker) != filepath.Join(root, "operator-faults") || !strings.HasSuffix(marker, ".used") {
		return domain.ErrInvalid
	}
	resolved, err := filepath.EvalSymlinks(marker)
	if err != nil || resolved != marker {
		return domain.ErrForbidden
	}
	dir, err := os.Stat(filepath.Dir(marker))
	if err != nil || !privateOwned(dir) {
		return domain.ErrForbidden
	}
	fd, err := syscall.Open(marker, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return err
	}
	f := os.NewFile(uintptr(fd), marker)
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || !privateOwned(info) {
		return domain.ErrForbidden
	}
	raw, err := io.ReadAll(io.LimitReader(f, 8193))
	if err != nil || len(raw) > 8192 {
		return domain.ErrInvalid
	}
	var record struct {
		faultPlan
		PID        int
		ObservedAt time.Time `json:"observed_at"`
	}
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.DisallowUnknownFields()
	if dec.Decode(&record) != nil || dec.Decode(new(any)) != io.EOF || record.Point != "after_start_intent" || record.Action != "exit" ||
		record.PID <= 1 || record.ObservedAt.IsZero() || record.ObservedAt.After(record.ExpiresAt) || record.ObservedAt.After(time.Now()) ||
		record.TenantID.Validate() != nil || record.RunID.Validate() != nil || record.WorkspaceID.Validate() != nil || record.Epoch == 0 ||
		record.OperationID.Validate() != nil || string(record.OperationID) != operation {
		return domain.ErrInvalid
	}
	if !errors.Is(syscall.Kill(record.PID, 0), syscall.ESRCH) {
		return errors.New("faulting process is still present")
	}
	sum := sha256.Sum256(raw)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_, err = e.CloseOperatorIncident(ctx, runner.InspectRequest{WorkspaceRequest: runner.WorkspaceRequest{TenantID: record.TenantID, RunID: record.RunID, WorkspaceID: record.WorkspaceID, Epoch: record.Epoch}, OperationID: record.OperationID}, hex.EncodeToString(sum[:]), reason)
	return err
}
func privateOwned(info os.FileInfo) bool {
	st, ok := info.Sys().(*syscall.Stat_t)
	return ok && st.Uid == uint32(os.Geteuid()) && info.Mode().Perm()&0077 == 0
}
