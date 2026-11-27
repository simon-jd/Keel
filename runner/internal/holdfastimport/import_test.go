package holdfastimport

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestRunnerImportRenames locks the B0.1 copy-and-rename contract: the forge-runtime
// runner is imported under module holdfast/runner, and the proto package, error
// domain, container name prefix and trusted-test mount use the holdfast names.
func TestRunnerImportRenames(t *testing.T) {
	root := filepath.Clean(filepath.Join("..", ".."))
	mustContain := map[string]string{
		"go.mod":                          "module holdfast/runner\n",
		"proto/runner/v1/runner.proto":    "package holdfast.runner.v1;",
		"internal/runnerclient/errors.go": `Domain: "holdfast.runner"`,
		"internal/sandbox/docker.go":      "dst=/holdfast-tests,readonly",
		"internal/runner/engine.go":       `JobID: "hf-" + hashBytes`,
		"testdata/graders/check.py":       "/holdfast-tests/invoke.py",
		"PROVENANCE.md":                   "/home/postedism/Desktop/mini claude code/forge-runtime",
	}
	for rel, needle := range mustContain {
		body, err := os.ReadFile(filepath.Join(root, rel))
		if err != nil {
			t.Fatalf("imported runner file %s: %v", rel, err)
		}
		if !strings.Contains(string(body), needle) {
			t.Fatalf("%s does not contain %q", rel, needle)
		}
	}
	if !strings.Contains(mustRead(t, root, "PROVENANCE.md"), "2026-11-26") {
		t.Fatal("PROVENANCE.md is missing the copy date")
	}
	// Split so this test source does not itself contain the retired spellings.
	forbidden := []string{"forge." + "runner", "/" + "forge-tests"}
	err := filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			if info.Name() == ".git" {
				return filepath.SkipDir
			}
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		if rel == "PROVENANCE.md" {
			return nil
		}
		body, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		text := string(body)
		for _, needle := range forbidden {
			if strings.Contains(text, needle) {
				t.Errorf("%s still contains %q", rel, needle)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func mustRead(t *testing.T, root, rel string) string {
	t.Helper()
	body, err := os.ReadFile(filepath.Join(root, rel))
	if err != nil {
		t.Fatalf("read %s: %v", rel, err)
	}
	return string(body)
}
