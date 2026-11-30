package runner

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"holdfast/runner/internal/domain"
)

type Claims struct {
	OperationID domain.ID `json:"operation_id,omitempty"`
	TransferID  domain.ID `json:"transfer_id,omitempty"`
	JournalID   string    `json:"journal_id,omitempty"`
	SourceID    string    `json:"source_id,omitempty"`
	ProfileID   string    `json:"profile_id,omitempty"`
	Baseline    string    `json:"baseline,omitempty"`
	Purpose     string    `json:"purpose,omitempty"`
	CleanupID   domain.ID `json:"cleanup_id,omitempty"`
	TenantID    domain.ID `json:"tenant_id"`
	RunID       domain.ID `json:"run_id"`
	WorkspaceID domain.ID `json:"workspace_id"`
	Epoch       uint64    `json:"epoch"`
	Permissions []string  `json:"permissions"`
	IssuedAt    time.Time `json:"issued_at"`
	ExpiresAt   time.Time `json:"expires_at"`
}
type Signer struct {
	key    []byte
	Skew   time.Duration
	MaxTTL time.Duration
}

func NewSigner(key []byte) (*Signer, error) {
	if len(key) < 32 {
		return nil, fmt.Errorf("%w: signing key needs at least 256 bits", domain.ErrInvalid)
	}
	return &Signer{key: append([]byte(nil), key...), Skew: time.Second, MaxTTL: 2 * time.Minute}, nil
}

// Sign requires the database lease expiry; a service identity alone cannot mint
// an arbitrarily long execution capability. Caller authenticates DB lease owner.
func (s *Signer) Sign(c Claims, leaseUntil time.Time) (string, error) {
	if c.Purpose != "" || c.CleanupID != "" {
		return "", domain.ErrForbidden
	}
	return s.sign(c, leaseUntil)
}

// SignCleanup uses an independent, database-backed maintenance lease. Its
// capability can only stop, inspect, snapshot or release the bound workspace;
// it can never prepare, adopt, verify or execute repository operations.
func (s *Signer) SignCleanup(c Claims, cleanupLeaseUntil time.Time) (string, error) {
	if c.Purpose != "cleanup" || c.CleanupID.Validate() != nil {
		return "", domain.ErrForbidden
	}
	return s.sign(c, cleanupLeaseUntil)
}
func (s *Signer) sign(c Claims, leaseUntil time.Time) (string, error) {
	if err := s.validate(c, c.IssuedAt); err != nil {
		return "", err
	}
	if c.ExpiresAt.After(leaseUntil.Add(-s.Skew)) {
		return "", fmt.Errorf("%w: grant outlives database lease safety margin", domain.ErrFenced)
	}
	body, err := json.Marshal(c)
	if err != nil {
		return "", err
	}
	encoded := base64.RawURLEncoding.EncodeToString(body)
	mac := hmac.New(sha256.New, s.key)
	_, _ = mac.Write([]byte(encoded))
	return encoded + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil)), nil
}
func (s *Signer) authenticated(token string, request WorkspaceRequest, now time.Time) (Claims, error) {
	if len(token) > 8192 {
		return Claims{}, domain.ErrForbidden
	}
	parts := strings.Split(token, ".")
	if len(parts) != 2 {
		return Claims{}, domain.ErrForbidden
	}
	mac := hmac.New(sha256.New, s.key)
	_, _ = mac.Write([]byte(parts[0]))
	signature, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil || !hmac.Equal(signature, mac.Sum(nil)) {
		return Claims{}, domain.ErrForbidden
	}
	body, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return Claims{}, domain.ErrForbidden
	}
	var c Claims
	if json.Unmarshal(body, &c) != nil {
		return Claims{}, domain.ErrForbidden
	}
	if err = s.validate(c, now); err != nil {
		return Claims{}, err
	}
	if c.TenantID != request.TenantID || c.RunID != request.RunID || c.WorkspaceID != request.WorkspaceID || c.Epoch != request.Epoch {
		return Claims{}, domain.ErrForbidden
	}

	return c, nil
}

func (s *Signer) Verify(token string, request WorkspaceRequest, permission string, now time.Time) error {
	c, err := s.authenticated(token, request, now)
	if err != nil {
		return err
	}
	if c.Purpose == "evidence" || c.Purpose == "legacy_successor" || !slices.Contains(c.Permissions, permission) {
		return domain.ErrForbidden
	}
	return nil
}

func validDigest(s string) bool {
	raw, err := hex.DecodeString(s)
	return err == nil && len(raw) == 32 && hex.EncodeToString(raw) == s
}
func (s *Signer) validate(c Claims, now time.Time) error {
	if c.Purpose != "evidence" && c.OperationID != "" {
		return domain.ErrForbidden
	}
	if c.Purpose != "evidence" && c.Purpose != "legacy_successor" && c.JournalID != "" {
		return domain.ErrForbidden
	}
	if c.Purpose != "legacy_successor" && (c.TransferID != "" || c.SourceID != "" || c.ProfileID != "" || c.Baseline != "") {
		return domain.ErrForbidden
	}
	switch c.Purpose {
	case "evidence":
		if c.OperationID.Validate() != nil || !validDigest(c.JournalID) || c.CleanupID != "" || !slices.Equal(c.Permissions, []string{"observe_operation"}) {
			return domain.ErrForbidden
		}
	case "legacy_successor":
		id, err := uuid.Parse(string(c.TransferID))
		if c.Epoch < 3 || c.CleanupID != "" || err != nil || id.String() != string(c.TransferID) || !validDigest(c.JournalID) ||
			!validDigest(c.Baseline) || c.SourceID == "" || c.ProfileID == "" || len(c.Permissions) != 1 || c.Permissions[0] != "adopt_legacy_successor" {
			return domain.ErrForbidden
		}
	case "":
		if c.CleanupID != "" {
			return domain.ErrForbidden
		}
	case "cleanup":
		if c.CleanupID.Validate() != nil {
			return domain.ErrForbidden
		}
	default:
		return domain.ErrForbidden
	}
	if len(c.Permissions) == 0 {
		return domain.ErrForbidden
	}
	for _, p := range c.Permissions {
		switch p {
		case "observe_operation":
			if c.Purpose != "evidence" {
				return domain.ErrForbidden
			}
		case "adopt_legacy_successor":
			if c.Purpose != "legacy_successor" {
				return domain.ErrForbidden
			}
		case "cancel", "snapshot", "inspect", "release":
		case "prepare", "adopt", "execute", "verify":
			if c.Purpose == "cleanup" {
				return domain.ErrForbidden
			}
		default:
			return domain.ErrForbidden
		}
	}

	if c.TenantID.Validate() != nil || c.RunID.Validate() != nil || c.WorkspaceID.Validate() != nil || c.Epoch == 0 || c.Epoch > uint64(^uint64(0)>>1) || c.IssuedAt.IsZero() || now.IsZero() || !c.ExpiresAt.After(now) || c.IssuedAt.After(now.Add(s.Skew)) || !c.ExpiresAt.After(c.IssuedAt) || c.ExpiresAt.Sub(c.IssuedAt) > s.MaxTTL {
		return domain.ErrFenced
	}
	return nil
}
