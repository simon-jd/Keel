package runner

import (
	"context"
	"errors"
	"testing"

	"holdfast/runner/internal/domain"
)

func TestUnconditionalPatchRequiresConfigFlag(t *testing.T) {
	for _, enabled := range []bool{false, true} {
		e, cfg, binding := fixture(t, nil, nil)
		if enabled {
			if err := e.Close(); err != nil {
				t.Fatal(err)
			}
			cfg.AllowUnconditionalPatch = true
			var err error
			e, err = Open(cfg)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = e.Close() })
		}
		next := "agent content"
		patch := func(version string) OperationRequest {
			return request(binding, "agent", "apply_patch", PatchArgs{Files: []FileEdit{{Path: "main.py", ExpectedSHA256: version, Content: &next}}}, 1)
		}
		// Enabling wildcard must not change exact-hash semantics.
		if _, err := e.StartOperation(context.Background(), patch("stale")); !errors.Is(err, domain.ErrConflict) {
			t.Fatalf("exact hash: %v", err)
		}
		req := patch("*")
		_, err := e.StartOperation(context.Background(), req)
		if !enabled {
			if !errors.Is(err, domain.ErrConflict) {
				t.Fatalf("default allowed wildcard: %v", err)
			}
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		op := waitOperation(t, e, binding, req.OperationID, true)
		if op.Status != Succeeded || op.AfterRevision != 2 || op.BeforeHash == op.AfterHash {
			t.Fatal(op)
		}
	}
}

func TestBenchmarkPreconditionReceiptSurvivesRestart(t *testing.T) {
	fault := errors.New("interrupted after reservation")
	e, cfg, b := fixture(t, func(point string) error {
		if point == "after_prepared" {
			return fault
		}
		return nil
	}, nil)
	text := "agent change"
	req := request(b, "raced", "apply_patch", PatchArgs{Files: []FileEdit{
		{Path: "new.txt", ExpectedSHA256: "absent", Content: &text},
		{Path: "main.py", ExpectedSHA256: hashBytes([]byte("an earlier read")), Content: &text},
	}}, 1)
	req.PolicyVersion = "write-staleness-v1"
	if _, err := e.StartOperation(context.Background(), req); !errors.Is(err, fault) {
		t.Fatal(err)
	}
	if err := e.Close(); err != nil {
		t.Fatal(err)
	}
	cfg.Fault = nil
	reopened, err := Open(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	got := waitOperation(t, reopened, b, req.OperationID, true)
	if got.Status != Failed || got.BeforeHash != got.AfterHash || got.AfterRevision != 1 || string(got.Result) != `{"error":"PRECONDITION_FAILED"}` {
		t.Fatal(got)
	}
	again, err := reopened.StartOperation(context.Background(), req)
	if err != nil || again.Status != Failed || again.Receipt != got.Receipt {
		t.Fatal(again, err)
	}
}
