package runner

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	"holdfast/runner/internal/domain"
	"holdfast/runner/internal/sandbox"
)

func (e *Engine) publishLogs(ctx context.Context, o *Operation) error {
	p, err := e.journal.logPolicy(ctx, o.Request.OperationID)
	if err != nil || p == nil {
		return err
	}
	summary, data, preview, err := readLogCapture(e.logDir(o.Request.WorkspaceID), *o, *p)
	if err != nil {
		return err
	}
	var job sandbox.Job
	if len(o.Result) > 0 && json.Unmarshal(o.Result, &job) != nil {
		return domain.ErrReconciliation
	}
	if job.NeverStarted {
		var intent bool
		if err = e.journal.db.QueryRowContext(ctx, `SELECT docker_start_intent FROM operations WHERE id=?`, o.Request.OperationID).Scan(&intent); err != nil {
			return err
		}
		if intent {
			return domain.ErrReconciliation
		}
		summary.Complete = true
		summary.DroppedKnown = true
		summary.Truncated = false
		summary.Reason = "never_started"
	}
	ref, err := e.config.Artifacts.Put(ctx, o.Request.TenantID, o.Request.RunID, "operation_log", bytes.NewReader(data))
	if err != nil {
		return err
	}
	if err = e.journal.pinArtifact(ctx, ref); err != nil {
		return err
	}
	summary.Artifact = ref
	job.Log = &summary
	job.StrictLogs = true
	job.Output = preview
	job.Truncated = summary.Truncated
	if !sandbox.VerificationLogValid(job) && o.Status != Cancelled && !e.unsealedExitKeepsSuccess(o, job, summary) {
		o.Status = Failed
	}
	o.Result, err = json.Marshal(job)
	return err
}

// unsealedExitKeepsSuccess is recovery after a process dies between docker start
// and Capture.Finish. An exited zero-status container, a consistent capture_gap
// spool with no metadata file, and one workspace-tree change stay Succeeded.
// The log remains incomplete and is not a verification log. A sealed
// capture_gap, any other invalid log, an unchanged tree, or a missing spool
// still fails closed.
func (e *Engine) unsealedExitKeepsSuccess(o *Operation, job sandbox.Job, summary sandbox.LogSummary) bool {
	if o.Status != Succeeded || !job.Started || job.Running || job.ExitCode != 0 {
		return false
	}
	if summary.Complete || summary.Reason != "capture_gap" || !summary.Truncated || summary.DroppedKnown || summary.DroppedBytes != 0 || summary.TerminationRequested {
		return false
	}
	if o.AfterHash == "" || o.AfterHash == o.BeforeHash {
		return false
	}
	spool := filepath.Join(e.logDir(o.Request.WorkspaceID), string(o.Request.OperationID)+".spool")
	info, err := os.Lstat(spool)
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	_, err = os.Lstat(spool + ".meta")
	return os.IsNotExist(err)
}

func (e *Engine) cleanupLogContainers(ctx context.Context, workspace domain.ID) error {
	rows, err := e.journal.db.QueryContext(ctx, `SELECT o.id,o.job_id,o.status,l.container_id FROM operations o JOIN operation_logs l ON l.operation_id=o.id WHERE o.workspace_id=? AND l.cleanup_state<>'removed'`, workspace)
	if err != nil {
		return err
	}
	type item struct {
		id                      domain.ID
		name, status, container string
	}
	var items []item
	for rows.Next() {
		var i item
		if err = rows.Scan(&i.id, &i.name, &i.status, &i.container); err != nil {
			rows.Close()
			return err
		}
		items = append(items, i)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	for _, i := range items {
		if !Status(i.status).Terminal() {
			return domain.ErrReconciliation
		}
		// No persisted container ID is not proof of absent side effects. Only a
		// never-dispatched row may be settled without a deletion acknowledgement.
		if i.container == "" {
			var intent bool
			if err = e.journal.db.QueryRowContext(ctx, `SELECT docker_start_intent FROM operations WHERE id=?`, i.id).Scan(&intent); err != nil {
				return err
			}
			if intent {
				return domain.ErrReconciliation
			}
		} else {
			cleaner, ok := e.config.Backend.(interface {
				RemoveOwned(context.Context, string, string) error
			})
			if !ok {
				return fmt.Errorf("%w: owned container cleanup unavailable", domain.ErrReconciliation)
			}
			if _, err = e.journal.db.ExecContext(ctx, `UPDATE operation_logs SET cleanup_state='removing' WHERE operation_id=?`, i.id); err != nil {
				return err
			}
			if err = cleaner.RemoveOwned(ctx, i.name, i.container); err != nil {
				return err
			}
		}
		if _, err = e.journal.db.ExecContext(ctx, `UPDATE operation_logs SET cleanup_state='removed' WHERE operation_id=?`, i.id); err != nil {
			return err
		}
	}
	return nil
}
