package organization

import (
	"context"
	"database/sql"
	"encoding/json"
	"time"

	"github.com/google/uuid"
)

func writeAudit(ctx context.Context, tx *sql.Tx, orgID string, actorMembershipID *string,
	action, targetType string, targetID *string, metadata any) error {
	var encoded []byte
	var err error
	if metadata != nil {
		encoded, err = json.Marshal(metadata)
		if err != nil {
			return err
		}
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO organization_audit_events
		(id,org_id,actor_membership_id,action,target_type,target_id,metadata_json,created_at)
		VALUES (?,?,?,?,?,?,?,?)`, uuid.NewString(), orgID, actorMembershipID, action, targetType, targetID,
		nullableJSON(encoded), time.Now().UTC())
	return err
}

func nullableJSON(value []byte) any {
	if len(value) == 0 {
		return nil
	}
	return string(value)
}
