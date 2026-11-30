package runner

import (
	"context"
	"encoding/json"
	"strings"
	"unicode"
	"unicode/utf8"

	"holdfast/runner/internal/domain"
	"holdfast/runner/internal/sandbox"
)

// CloseOperatorIncident is local-only. The executable authenticates the consumed
// private fault marker before opening the pool. This method is absent from Service.
func (e *Engine) CloseOperatorIncident(ctx context.Context, r InspectRequest, markerDigest, reason string) (Operation, error) {
	if !validDigest(markerDigest) || strings.TrimSpace(reason) == "" || len(reason) > 200 || !utf8.ValidString(reason) || strings.IndexFunc(reason, unicode.IsControl) >= 0 {
		return Operation{}, domain.ErrInvalid
	}
	unlock, err := e.lock(ctx, r.WorkspaceID)
	if err != nil {
		return Operation{}, err
	}
	defer unlock()
	w, err := e.journal.workspace(ctx, r.WorkspaceID)
	if err != nil {
		return Operation{}, err
	}
	if err = workspaceBinding(w, r.WorkspaceRequest); err != nil {
		return Operation{}, err
	}
	if w.Epoch != r.Epoch {
		return Operation{}, domain.ErrFenced
	}
	o, err := e.journal.operation(ctx, r.OperationID)
	if err != nil {
		return Operation{}, err
	}
	req := o.Request
	if req.WorkspaceID != r.WorkspaceID || req.RunID != r.RunID || req.TenantID != r.TenantID || req.Epoch != r.Epoch || !isProcess(req.Kind) {
		return Operation{}, domain.ErrForbidden
	}
	if o.Status.Terminal() {
		var facts sandbox.Job
		if o.Status == Cancelled && o.Receipt.SHA256 != "" && json.Unmarshal(o.Result, &facts) == nil && facts.OperatorClosed && !facts.NeverStarted && facts.OperatorReason == reason && facts.OperatorMarker == markerDigest {
			return o, nil
		}
		return Operation{}, domain.ErrConflict
	}
	if o.Status != Unknown || w.ActiveOperation != r.OperationID || w.Released {
		return Operation{}, domain.ErrReconciliation
	}
	var container string
	var intent bool
	err = e.journal.db.QueryRowContext(ctx, "SELECT l.container_id,o.docker_start_intent FROM operation_logs l JOIN operations o ON o.id=l.operation_id WHERE o.id=?", r.OperationID).Scan(&container, &intent)
	if err != nil {
		return Operation{}, err
	}
	if !intent || !validDigest(container) || o.JobID != e.operationRecord(req, "").JobID {
		return Operation{}, domain.ErrReconciliation
	}
	job, err := e.config.Backend.Inspect(ctx, o.JobID)
	if err != nil {
		return Operation{}, err
	}
	if job.OperationID != r.OperationID || job.ContainerID != container || strings.TrimPrefix(job.ContainerName, "/") != o.JobID || !job.StrictLogs || job.Started || job.Running || job.NeverStarted {
		return Operation{}, domain.ErrReconciliation
	}
	job.OperatorClosed, job.OperatorReason, job.OperatorMarker = true, reason, markerDigest
	result, err := json.Marshal(job)
	if err != nil {
		return Operation{}, err
	}
	e.complete(o, Cancelled, result, nil)
	saved, err := e.journal.operation(ctx, r.OperationID)
	if err != nil {
		return Operation{}, err
	}
	if saved.Status != Cancelled || saved.Receipt.SHA256 == "" {
		return Operation{}, domain.ErrReconciliation
	}
	return saved, nil
}
