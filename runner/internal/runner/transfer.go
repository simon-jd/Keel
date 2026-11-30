package runner

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"holdfast/runner/internal/artifact"
	"holdfast/runner/internal/domain"
	"slices"
)

// The specialized ticket has no normal runner permissions.
func (e *Engine) transferAuthority(r WorkspaceRequest) (Claims, error) {
	claims, err := e.config.Signer.authenticated(r.Grant, r, e.config.Now())
	if err != nil {
		return Claims{}, err
	}
	if claims.Purpose == "legacy_successor" || (claims.Purpose == "" && slices.Contains(claims.Permissions, "adopt")) {
		return claims, nil
	}
	return Claims{}, domain.ErrForbidden
}

func (e *Engine) beginTransfer(ctx context.Context, r WorkspaceRequest) (*StopReceipt, error) {
	tx, err := e.journal.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	w, err := scanWorkspace(tx.QueryRowContext(ctx, "SELECT "+workspaceColumns+" FROM workspaces WHERE id=?", r.WorkspaceID))
	if err != nil {
		return nil, err
	}
	if err := workspaceBinding(w, r); err != nil {
		return nil, err
	}
	if w.Stopped || w.Released || r.Epoch < w.Epoch {
		return nil, domain.ErrFenced
	}
	ticket, err := e.transferAuthority(r)
	if err != nil {
		return nil, err
	}
	if ticket.TransferID != "" {
		var journalID string
		if err = tx.QueryRowContext(ctx, "SELECT id FROM journal_identity WHERE singleton=1").Scan(&journalID); err != nil {
			return nil, err
		}
		if journalID != ticket.JournalID || w.SourceID != ticket.SourceID || w.ProfileID != ticket.ProfileID || w.BaselineHash != ticket.Baseline {
			return nil, domain.ErrFenced
		}
	}
	var requestID string
	var raw []byte
	err = tx.QueryRowContext(ctx, "SELECT receipt,request_id FROM workspace_transfers WHERE workspace=? AND epoch=?", w.ID, r.Epoch).Scan(&raw, &requestID)
	if err == nil {
		if string(ticket.TransferID) != requestID {
			return nil, domain.ErrFenced
		}
		if w.Epoch != r.Epoch {
			return nil, domain.ErrFenced
		}
		if len(raw) == 0 {
			if !w.Adopting {
				return nil, domain.ErrReconciliation
			}
			return nil, nil
		}
		var receipt StopReceipt
		if err := json.Unmarshal(raw, &receipt); err != nil {
			return nil, err
		}
		return &receipt, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if ticket.TransferID != "" {
		var legacy bool
		if err = tx.QueryRowContext(ctx, "SELECT transfer_birth_epoch IS NULL AND NOT EXISTS (SELECT 1 FROM workspace_transfers WHERE workspace=?) FROM workspaces WHERE id=?", w.ID, w.ID).Scan(&legacy); err != nil {
			return nil, err
		}
		if !legacy || w.Epoch != r.Epoch-1 {
			return nil, domain.ErrFenced
		}
	}
	if r.Epoch == w.Epoch {
		var birth sql.NullInt64
		if err = tx.QueryRowContext(ctx, "SELECT transfer_birth_epoch FROM workspaces WHERE id=?", w.ID).Scan(&birth); err != nil {
			return nil, err
		}
		if !birth.Valid || birth.Int64 != int64(r.Epoch) || w.Adopting {
			return nil, domain.ErrFenced
		}
	}
	if _, err = tx.ExecContext(ctx, "INSERT INTO workspace_transfers(workspace,epoch,prior_epoch,prior_op,request_id) VALUES(?,?,?,?,?)", w.ID, r.Epoch, w.Epoch, w.ActiveOperation, ticket.TransferID); err != nil {
		return nil, err
	}
	if _, err = tx.ExecContext(ctx, "UPDATE workspaces SET epoch=?,adopting=1 WHERE id=?", r.Epoch, w.ID); err != nil {
		return nil, err
	}
	return nil, tx.Commit()
}

func (e *Engine) finishTransfer(ctx context.Context, r WorkspaceRequest, w Workspace) (StopReceipt, error) {
	if w.Epoch != r.Epoch || w.Stopped || w.Released || !w.Adopting || w.ActiveOperation != "" {
		return StopReceipt{}, domain.ErrFenced
	}
	w.Adopting = false
	receipt := StopReceipt{Workspace: w, NoActiveOperations: true}
	payload, err := json.Marshal(receipt)
	if err != nil {
		return StopReceipt{}, err
	}
	err = artifact.WithPublication(ctx, e.config.Artifacts, func(locked context.Context) error {
		var err error
		if err = e.fault("before_transfer_artifact"); err != nil {
			return err
		}
		receipt.Ref, err = e.config.Artifacts.Put(locked, r.TenantID, r.RunID, "workspace_stop", bytes.NewReader(payload))
		if err != nil {
			return err
		}
		if err = e.fault("after_transfer_artifact"); err != nil {
			return err
		}
		ref, err := json.Marshal(receipt.Ref)
		if err != nil {
			return err
		}
		encoded, err := json.Marshal(receipt)
		if err != nil {
			return err
		}
		tx, err := e.journal.db.BeginTx(locked, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		res, err := tx.ExecContext(locked, "UPDATE workspaces SET adopting=0 WHERE id=? AND epoch=? AND active_operation='' AND stopped=0 AND released=0 AND adopting=1", w.ID, r.Epoch)
		if err != nil {
			return err
		}
		n, err := res.RowsAffected()
		if err != nil || n != 1 {
			return domain.ErrFenced
		}
		_, err = tx.ExecContext(locked, "INSERT INTO runner_artifacts(object_key,ref_json) VALUES(?,?) ON CONFLICT DO NOTHING", receipt.Ref.ObjectKey, string(ref))
		if err != nil {
			return err
		}
		var pinned string
		if err = tx.QueryRowContext(locked, "SELECT ref_json FROM runner_artifacts WHERE object_key=?", receipt.Ref.ObjectKey).Scan(&pinned); err != nil {
			return err
		}
		if !artifactRefJSON(pinned, receipt.Ref) {
			return domain.ErrConflict
		}
		res, err = tx.ExecContext(locked, "UPDATE workspace_transfers SET receipt=? WHERE workspace=? AND epoch=? AND receipt IS NULL", encoded, w.ID, r.Epoch)
		if err != nil {
			return err
		}
		n, err = res.RowsAffected()
		if err != nil || n != 1 {
			return domain.ErrFenced
		}
		if err := e.fault("before_transfer_commit"); err != nil {
			return err
		}
		return tx.Commit()
	})
	if err == nil {
		err = e.fault("after_transfer_commit")
	}
	return receipt, err
}
