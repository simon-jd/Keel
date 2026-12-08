package runner

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"holdfast/runner/internal/domain"
)

// modelEndLine is the maximum the coding tool schema advertises for end_line.
const modelEndLine = 9007199254740991

// legacyRead is the read_file range rule before clamping. An end past the last
// line is rejected. Lines are strings.Split(content, "\n"), as in fileTool.
func legacyRead(content string, startLine, endLine int) (start int, body string, ok bool) {
	lines := strings.Split(content, "\n")
	start, end := startLine, endLine
	if start == 0 {
		start = 1
	}
	if end == 0 {
		end = len(lines)
	}
	if start < 1 || end < start || start > len(lines) || end > len(lines) {
		return 0, "", false
	}
	return start, strings.Join(lines[start-1:end], "\n"), true
}

type readCase struct {
	name          string
	body          string
	path          string
	start         int
	end           int
	endHuge       bool
	wantErr       string
	succeedsToday bool
}

func TestReadFileClamp(t *testing.T) {
	const plain = "alpha\nbeta\ngamma"
	const trailed = "alpha\nbeta\ngamma\n"
	e, _, r := fixture(t, nil, nil)
	dir := e.workspacePath(r.WorkspaceID)
	for _, file := range []struct{ name, body string }{{"plain.txt", plain}, {"trailed.txt", trailed}} {
		if err := os.WriteFile(filepath.Join(dir, file.name), []byte(file.body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	cases := []readCase{
		{name: "clamp-plain", body: plain, path: "plain.txt", start: 1, end: 10},
		{name: "clamp-trailed", body: trailed, path: "trailed.txt", start: 2, end: 9},
		{name: "exact-last-plain", body: plain, path: "plain.txt", start: 3, end: 3, succeedsToday: true},
		{name: "exact-last-trailed", body: trailed, path: "trailed.txt", start: 4, end: 4, succeedsToday: true},
		{name: "omit-end-plain", body: plain, path: "plain.txt", start: 2, succeedsToday: true},
		{name: "omit-end-trailed", body: trailed, path: "trailed.txt", start: 1, succeedsToday: true},
		{name: "omit-both-plain", body: plain, path: "plain.txt", succeedsToday: true},
		{name: "omit-both-trailed", body: trailed, path: "trailed.txt", succeedsToday: true},
		{name: "huge-end-plain", body: plain, path: "plain.txt", start: 1, endHuge: true},
		{name: "huge-end-trailed", body: trailed, path: "trailed.txt", endHuge: true},
		{name: "start-past-plain", body: plain, path: "plain.txt", start: 4, wantErr: domain.ErrInvalid.Error()},
		{name: "start-past-trailed", body: trailed, path: "trailed.txt", start: 5, end: 5, wantErr: domain.ErrInvalid.Error()},
		{name: "end-before-start-plain", body: plain, path: "plain.txt", start: 2, end: 1, wantErr: domain.ErrInvalid.Error()},
		{name: "end-before-start-trailed", body: trailed, path: "trailed.txt", start: 4, end: 2, wantErr: domain.ErrInvalid.Error()},
		{name: "legacy-first-plain", body: plain, path: "plain.txt", start: 1, end: 1, succeedsToday: true},
		{name: "legacy-mid-trailed", body: trailed, path: "trailed.txt", start: 1, end: 2, succeedsToday: true},
		{name: "legacy-span-plain", body: plain, path: "plain.txt", start: 2, end: 3, succeedsToday: true},
		{name: "legacy-full-trailed", body: trailed, path: "trailed.txt", start: 1, end: 4, succeedsToday: true},
		{name: "unsafe-path", path: "../secret", wantErr: domain.ErrInvalid.Error()},
		{name: "missing-file", path: "missing.txt", wantErr: domain.ErrNotFound.Error()},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			endArg := tc.end
			if tc.endHuge {
				endArg = modelEndLine
			}
			if tc.wantErr == "" {
				_, _, legacyOK := legacyRead(tc.body, tc.start, endArg)
				if legacyOK != tc.succeedsToday {
					t.Fatalf("old rule accepted=%v, case says succeedsToday=%v", legacyOK, tc.succeedsToday)
				}
			}
			args := map[string]any{"path": tc.path}
			if tc.start != 0 {
				args["start_line"] = tc.start
			}
			if tc.endHuge {
				args["end_line"] = modelEndLine
			} else if tc.end != 0 {
				args["end_line"] = tc.end
			}
			if _, err := e.StartOperation(context.Background(), request(r, domain.ID(tc.name), "read_file", args, 1)); err != nil {
				t.Fatal(err)
			}
			op := waitOperation(t, e, r, domain.ID(tc.name), true)
			if op.AfterRevision != 1 {
				t.Fatalf("read changed the workspace: %+v", op)
			}
			if tc.wantErr != "" {
				if op.Status != Failed || op.Error != tc.wantErr {
					t.Fatalf("status=%s err=%q result=%s, want failed %s", op.Status, op.Error, op.Result, tc.wantErr)
				}
				return
			}
			if op.Status != Succeeded {
				t.Fatalf("status=%s err=%q result=%s", op.Status, op.Error, op.Result)
			}
			var got struct {
				Path       string `json:"path"`
				SHA256     string `json:"sha256"`
				StartLine  int    `json:"start_line"`
				EndLine    int    `json:"end_line"`
				TotalLines int    `json:"total_lines"`
				Content    string `json:"content"`
			}
			if err := json.Unmarshal(op.Result, &got); err != nil {
				t.Fatal(err)
			}
			var keys map[string]json.RawMessage
			if err := json.Unmarshal(op.Result, &keys); err != nil {
				t.Fatal(err)
			}
			for _, key := range []string{"path", "sha256", "start_line", "content", "end_line", "total_lines"} {
				if _, ok := keys[key]; !ok {
					t.Fatalf("result missing %s: %s", key, op.Result)
				}
			}
			if len(keys) != 6 {
				t.Fatalf("result fields: %s", op.Result)
			}
			lines := strings.Split(tc.body, "\n")
			start, end := tc.start, endArg
			if start == 0 {
				start = 1
			}
			if end == 0 {
				end = len(lines)
			}
			if end > len(lines) {
				end = len(lines)
			}
			body := strings.Join(lines[start-1:end], "\n")
			sha := hashBytes([]byte(tc.body))
			if got.Path != tc.path || got.SHA256 != sha || got.StartLine != start || got.Content != body {
				t.Fatalf("got path=%s sha=%s start=%d content=%q; want path=%s sha=%s start=%d content=%q",
					got.Path, got.SHA256, got.StartLine, got.Content, tc.path, sha, start, body)
			}
			if got.EndLine != end || got.TotalLines != len(lines) {
				t.Fatalf("end_line=%d total_lines=%d, want end_line=%d total_lines=%d", got.EndLine, got.TotalLines, end, len(lines))
			}
			if tc.succeedsToday {
				legacyStart, legacyBody, legacyOK := legacyRead(tc.body, tc.start, endArg)
				if !legacyOK || got.Path != tc.path || got.SHA256 != sha || got.StartLine != legacyStart || got.Content != legacyBody {
					t.Fatalf("fields diverged from the old successful result: got start=%d content=%q; old ok=%v start=%d content=%q",
						got.StartLine, got.Content, legacyOK, legacyStart, legacyBody)
				}
			}
		})
	}
}
