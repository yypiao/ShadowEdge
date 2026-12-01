package sync

import (
	"context"
	"database/sql"
	"encoding/json"
	"time"

	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
)

type bindingRow struct {
	id, userID, workspaceID, localWorkspaceID, deviceID string
	idempotencyKey, manifestHash                        string
	configSchemaVersion                                 int
	resourceCounts                                      []byte
	status                                              string
	createdAt                                           time.Time
	confirmedAt, unboundAt                              sql.NullTime
}

type stateRow struct {
	latestChangeSeq                     int64
	activeSnapshotID                    sql.NullString
	recoveryWrappedKey, recoveryKeyHint sql.NullString
	keyMode                             string
	managedWorkspaceKey                 sql.NullString
}

type snapshotRow struct {
	id, status, manifestHash                 string
	expectedObjectCount, receivedObjectCount int
	expectedBaseChangeSeq                    int64
	expiresAt                                time.Time
}

type objectRow struct {
	workspaceID, resourceType, resourceID string
	revision                              int64
	changeSeq                             sql.NullInt64
	keyVersion, schemaVersion             int
	ciphertext, wrappedKey, iv            string
	payloadHash                           string
	deleted                               bool
}

const bindingColumns = `id,user_id,workspace_id,local_workspace_id,device_id,idempotency_key,
	config_schema_version,manifest_hash,resource_counts,status,created_at,confirmed_at,unbound_at`

func scanBinding(scanner interface{ Scan(...any) error }) (bindingRow, error) {
	var row bindingRow
	err := scanner.Scan(&row.id, &row.userID, &row.workspaceID, &row.localWorkspaceID, &row.deviceID,
		&row.idempotencyKey, &row.configSchemaVersion, &row.manifestHash, &row.resourceCounts,
		&row.status, &row.createdAt, &row.confirmedAt, &row.unboundAt)
	return row, err
}

func (row bindingRow) binding() (api.ConfigurationBinding, error) {
	var counts api.ResourceCounts
	if err := json.Unmarshal(row.resourceCounts, &counts); err != nil {
		return api.ConfigurationBinding{}, err
	}
	return api.ConfigurationBinding{ID: row.id, UserID: row.userID, WorkspaceID: row.workspaceID,
		LocalWorkspaceID: row.localWorkspaceID, DeviceID: row.deviceID, IdempotencyKey: row.idempotencyKey,
		ConfigSchemaVersion: row.configSchemaVersion, ManifestHash: row.manifestHash, ResourceCounts: counts,
		Status: row.status, CreatedAt: timestamp(row.createdAt), ConfirmedAt: nullableTimestamp(row.confirmedAt),
		UnboundAt: nullableTimestamp(row.unboundAt)}, nil
}

const objectColumns = `workspace_id,resource_type,resource_id,revision,change_seq,key_version,
	ciphertext,wrapped_key,iv,payload_hash,schema_version,deleted`

func scanObject(scanner interface{ Scan(...any) error }) (objectRow, error) {
	var row objectRow
	err := scanner.Scan(&row.workspaceID, &row.resourceType, &row.resourceID, &row.revision, &row.changeSeq,
		&row.keyVersion, &row.ciphertext, &row.wrappedKey, &row.iv, &row.payloadHash, &row.schemaVersion, &row.deleted)
	return row, err
}

func (row objectRow) object() api.SyncObject {
	var changeSeq *int64
	if row.changeSeq.Valid {
		value := row.changeSeq.Int64
		changeSeq = &value
	}
	return api.SyncObject{WorkspaceID: row.workspaceID, ResourceType: row.resourceType, ResourceID: row.resourceID,
		Revision: row.revision, ChangeSeq: changeSeq, Deleted: row.deleted, Envelope: api.SyncCipherEnvelope{
			Ciphertext: row.ciphertext, WrappedKey: row.wrappedKey, IV: row.iv, PayloadHash: row.payloadHash,
			KeyVersion: row.keyVersion, SchemaVersion: row.schemaVersion,
		}}
}

func timestamp(value time.Time) string { return value.UTC().Format("2006-01-02T15:04:05.000Z") }

func nullableTimestamp(value sql.NullTime) *string {
	if !value.Valid {
		return nil
	}
	result := timestamp(value.Time)
	return &result
}

func insertObject(ctx context.Context, tx *sql.Tx, workspaceID string, object api.SyncObject, changeSeq *int64, stagingSnapshotID *string) error {
	_, err := tx.ExecContext(ctx, `INSERT INTO sync_objects
		(workspace_id,resource_type,resource_id,revision,change_seq,key_version,ciphertext,wrapped_key,iv,payload_hash,schema_version,deleted,staging_snapshot_id,created_at,updated_at)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`, workspaceID, object.ResourceType,
		object.ResourceID, object.Revision, changeSeq, object.Envelope.KeyVersion, object.Envelope.Ciphertext,
		object.Envelope.WrappedKey, object.Envelope.IV, object.Envelope.PayloadHash, object.Envelope.SchemaVersion,
		object.Deleted, stagingSnapshotID)
	return err
}
