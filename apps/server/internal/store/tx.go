package store

import (
	"context"
	"database/sql"
)

func WithTx[T any](ctx context.Context, db *sql.DB, operation func(*sql.Tx) (T, error)) (T, error) {
	tx, err := db.BeginTx(ctx, nil)
	var zero T
	if err != nil {
		return zero, err
	}
	defer func() { _ = tx.Rollback() }()
	value, err := operation(tx)
	if err != nil {
		return zero, err
	}
	if err := tx.Commit(); err != nil {
		return zero, err
	}
	return value, nil
}
