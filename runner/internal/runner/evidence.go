package runner

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"holdfast/runner/internal/domain"
	"holdfast/runner/internal/sandbox"
)

// inspectEvidence can read a settled fact after execution authority has changed.
// It neither reconciles an orphan nor establishes absence on a live workspace.
func (e *Engine) inspectEvidence(ctx context.Context, r InspectRequest, c Claims) (Operation, error) {
	if c.OperationID != r.OperationID {
		return Operation{}, domain.ErrForbidden
	}
	bounded, cancel := context.WithTimeout(ctx, 200*time.Millisecond)
	defer cancel()
	unlock, err := e.lock(bounded, r.WorkspaceID)
	if err != nil {
		return Operation{}, err
	}
	defer unlock()
	if _, err = e.config.Signer.authenticated(r.Grant, r.WorkspaceRequest, e.config.Now()); err != nil {
		return Operation{}, err
	}
	tx, err := e.journal.db.BeginTx(bounded, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return Operation{}, err
	}
	defer tx.Rollback()
	var journal string
	if err = tx.QueryRowContext(bounded, "SELECT id FROM journal_identity WHERE singleton=1").Scan(&journal); err != nil {
		return Operation{}, err
	}
	if journal != c.JournalID {
		return Operation{}, domain.ErrFenced
	}
	w, err := scanWorkspace(tx.QueryRowContext(bounded, "SELECT "+workspaceColumns+" FROM workspaces WHERE id=?", r.WorkspaceID))
	if errors.Is(err, domain.ErrNotFound) {
		return Operation{}, domain.ErrFenced
	}
	if err != nil {
		return Operation{}, err
	}
	if err = workspaceBinding(w, r.WorkspaceRequest); err != nil {
		return Operation{}, err
	}
	if w.Epoch != r.Epoch {
		return Operation{}, domain.ErrFenced
	}
	o, err := scanOperation(tx.QueryRowContext(bounded, "SELECT "+operationColumns+" FROM operations WHERE id=?", r.OperationID))
	if errors.Is(err, domain.ErrNotFound) {
		if w.Stopped || w.Released {
			return Operation{}, domain.ErrWorkspaceRetired
		}
		return Operation{}, domain.ErrReconciliation
	}
	if err != nil {
		return Operation{}, err
	}
	req := o.Request
	if req.WorkspaceID != w.ID || req.TenantID != w.TenantID || req.RunID != w.RunID || req.OperationID != r.OperationID {
		return Operation{}, domain.ErrForbidden
	}
	if o.Status.Terminal() && o.Receipt.SHA256 != "" {
		return o, nil
	}
	if o.Status == Unknown && o.Error != "" && (o.Error != sandbox.ErrJobNotFound.Error() || w.Adopting || w.Stopped || w.Released) {
		return o, nil
	}
	return Operation{}, domain.ErrReconciliation
}
