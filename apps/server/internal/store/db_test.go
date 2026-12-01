package store

import (
	"testing"

	"github.com/go-sql-driver/mysql"
)

func TestDatabaseURLToDSN(t *testing.T) {
	dsn, err := DSN("mysql://shadowedge:p%40ss@127.0.0.1:3306/shadowedge?timeout=5s")
	if err != nil {
		t.Fatal(err)
	}
	cfg, err := mysql.ParseDSN(dsn)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.User != "shadowedge" || cfg.Passwd != "p@ss" || cfg.Addr != "127.0.0.1:3306" ||
		cfg.DBName != "shadowedge" || !cfg.ParseTime || cfg.Timeout.String() != "5s" {
		t.Fatalf("连接配置转换不正确: %+v", cfg)
	}
}

func TestRejectsInvalidDatabaseURL(t *testing.T) {
	for _, value := range []string{"", "https://localhost/db", "mysql://localhost", "not a url"} {
		if _, err := DSN(value); err == nil {
			t.Fatalf("应拒绝 DATABASE_URL %q", value)
		}
	}
}
