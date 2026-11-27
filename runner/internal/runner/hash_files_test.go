package runner

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"holdfast/runner/internal/domain"
)

func TestHashFilesMatchesReadFileHashes(t *testing.T) {
	e, _, r := fixture(t, nil, nil)
	if _, err := e.StartOperation(context.Background(), request(r, "read-main", "read_file", ReadArgs{Path: "main.py"}, 1)); err != nil {
		t.Fatal(err)
	}
	readOp := waitOperation(t, e, r, "read-main", true)
	if readOp.Status != Succeeded {
		t.Fatalf("read_file: %+v", readOp)
	}
	var read struct {
		Path    string `json:"path"`
		SHA256  string `json:"sha256"`
		Content string `json:"content"`
	}
	if err := json.Unmarshal(readOp.Result, &read); err != nil {
		t.Fatal(err)
	}
	disk, err := os.ReadFile(filepath.Join(e.workspacePath(r.WorkspaceID), "main.py"))
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(disk)
	diskHash := hex.EncodeToString(sum[:])
	contentSum := sha256.Sum256([]byte(read.Content))
	if read.Path != "main.py" || read.SHA256 == "" || read.SHA256 != diskHash || hex.EncodeToString(contentSum[:]) != read.SHA256 {
		t.Fatalf("read_file hash does not match file bytes: %+v disk=%s", read, diskHash)
	}
	before := append([]byte(nil), disk...)
	if _, err := e.StartOperation(context.Background(), request(r, "hash-main", "hash_files", map[string]any{"paths": []string{"main.py", "test_main.py"}}, 1)); err != nil {
		t.Fatalf("hash_files start: %v", err)
	}
	hashOp := waitOperation(t, e, r, "hash-main", true)
	if hashOp.Status != Succeeded || hashOp.AfterRevision != 1 {
		t.Fatalf("hash_files is not a read-only success: %+v", hashOp)
	}
	var hashed struct {
		Files []struct {
			Path   string `json:"path"`
			SHA256 string `json:"sha256"`
		} `json:"files"`
	}
	if err := json.Unmarshal(hashOp.Result, &hashed); err != nil {
		t.Fatal(err)
	}
	if len(hashed.Files) != 2 || hashed.Files[0].Path != "main.py" || hashed.Files[1].Path != "test_main.py" {
		t.Fatalf("hash_files result: %+v", hashed.Files)
	}
	other, err := os.ReadFile(filepath.Join(e.workspacePath(r.WorkspaceID), "test_main.py"))
	if err != nil {
		t.Fatal(err)
	}
	otherSum := sha256.Sum256(other)
	if hashed.Files[0].SHA256 != read.SHA256 || hashed.Files[1].SHA256 != hex.EncodeToString(otherSum[:]) {
		t.Fatalf("hash_files hashes do not match read_file and file bytes: %+v read=%s", hashed.Files, read.SHA256)
	}
	if strings.Contains(string(hashOp.Result), string(disk)) || strings.Contains(string(hashOp.Result), string(other)) {
		t.Fatal("hash_files returned file contents")
	}
	after, err := os.ReadFile(filepath.Join(e.workspacePath(r.WorkspaceID), "main.py"))
	if err != nil || string(after) != string(before) {
		t.Fatalf("hash_files changed the workspace: %q %v", after, err)
	}
}

func TestHashFilesRejectsPathsOutsideWorkspace(t *testing.T) {
	e, _, r := fixture(t, nil, nil)
	secret := []byte("outside-workspace-secret\n")
	secretPath := filepath.Join(filepath.Dir(e.workspacePath(r.WorkspaceID)), "secret")
	if err := os.WriteFile(secretPath, secret, 0600); err != nil {
		t.Fatal(err)
	}
	secretHash := hashBytes(secret)
	original, err := os.ReadFile(filepath.Join(e.workspacePath(r.WorkspaceID), "main.py"))
	if err != nil {
		t.Fatal(err)
	}
	paths := []string{"../secret", "/etc/passwd", "foo/../../secret", "..\\secret"}
	for i, path := range paths {
		id := domain.ID("outside-" + string(rune('a'+i)))
		req := request(r, id, "hash_files", map[string]any{"paths": []string{path}}, 1)
		if _, err := e.StartOperation(context.Background(), req); err != nil {
			t.Fatalf("hash_files %q was rejected before the path check: %v", path, err)
		}
		op := waitOperation(t, e, r, id, true)
		if op.Status != Failed || !strings.Contains(op.Error, "outside the workspace") {
			t.Fatalf("path %q was not rejected: status=%s err=%q result=%s", path, op.Status, op.Error, op.Result)
		}
		if op.AfterRevision != 1 || strings.Contains(op.Error, secretHash) || strings.Contains(string(op.Result), secretHash) || strings.Contains(string(op.Result), string(secret)) {
			t.Fatalf("path %q leaked or changed the workspace: %+v", path, op)
		}
	}
	after, err := os.ReadFile(filepath.Join(e.workspacePath(r.WorkspaceID), "main.py"))
	if err != nil || string(after) != string(original) {
		t.Fatalf("rejected hash_files changed the workspace: %q %v", after, err)
	}
}

func TestHashFilesReportsMissingFilesWithoutFailingTheBatch(t *testing.T) {
	e, _, r := fixture(t, nil, nil)
	if _, err := e.StartOperation(context.Background(), request(r, "hash-missing", "hash_files", map[string]any{"paths": []string{"main.py", "deleted.py", "pkg/gone.py"}}, 1)); err != nil {
		t.Fatalf("hash_files start: %v", err)
	}
	op := waitOperation(t, e, r, "hash-missing", true)
	if op.Status != Succeeded || op.AfterRevision != 1 {
		t.Fatalf("a missing file failed the batch: %+v", op)
	}
	var hashed struct {
		Files []struct {
			Path    string `json:"path"`
			SHA256  string `json:"sha256"`
			Missing bool   `json:"missing"`
		} `json:"files"`
	}
	if err := json.Unmarshal(op.Result, &hashed); err != nil {
		t.Fatal(err)
	}
	disk, err := os.ReadFile(filepath.Join(e.workspacePath(r.WorkspaceID), "main.py"))
	if err != nil {
		t.Fatal(err)
	}
	if len(hashed.Files) != 3 || hashed.Files[0].Path != "main.py" || hashed.Files[0].Missing || hashed.Files[0].SHA256 != hashBytes(disk) {
		t.Fatalf("present file was not hashed: %s", op.Result)
	}
	for i, name := range []string{"deleted.py", "pkg/gone.py"} {
		got := hashed.Files[i+1]
		if got.Path != name || !got.Missing || got.SHA256 != "" {
			t.Fatalf("missing file %q was not reported as missing: %s", name, op.Result)
		}
	}
}
