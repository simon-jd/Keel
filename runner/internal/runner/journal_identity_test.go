package runner

import (
	"context"
	"database/sql"
	"path/filepath"
	"strings"
	"testing"
)

func TestJournalIdentityStableAcrossReopenAndDistinctAcrossFiles(t *testing.T) {
	first := ""
	for _, name := range []string{"one", "two"} {
		filename := filepath.Join(t.TempDir(), name+".sqlite")
		j, err := openJournal(filename)
		if err != nil {
			t.Fatal(err)
		}
		id, err := j.identity(context.Background())
		if err != nil || len(id) != 64 {
			t.Fatalf("identity %q %v", id, err)
		}
		j.db.Close()
		j, err = openJournal(filename)
		if err != nil {
			t.Fatal(err)
		}
		again, err := j.identity(context.Background())
		j.db.Close()
		if err != nil || again != id {
			t.Fatal("identity changed across reopen")
		}
		if first == id {
			t.Fatal("distinct journals share an identity")
		}
		first = id
	}
}
func TestExistingV4NeverInventsMissingOrMalformedIdentity(t *testing.T) {
	for _, damage := range []string{"table", "row", "malformed"} {
		t.Run(damage, func(t *testing.T) {
			filename := filepath.Join(t.TempDir(), "journal.sqlite")
			j, err := openJournal(filename)
			if err != nil {
				t.Fatal(err)
			}
			statement := `DROP TABLE journal_identity`
			if damage == "row" {
				statement = `DELETE FROM journal_identity`
			}
			if damage == "malformed" {
				statement = `UPDATE journal_identity SET id='` + strings.Repeat("A", 64) + `'`
			}
			if _, err = j.db.Exec(statement); err != nil {
				t.Fatal(err)
			}
			j.db.Close()
			if reopened, err := openJournal(filename); err == nil {
				reopened.db.Close()
				t.Fatal("existing v4 identity silently repaired")
			}
		})
	}
}
func TestV3MigrationCreatesIdentityWithoutChangingLegacyDispatchEvidence(t *testing.T) {
	filename := filepath.Join(t.TempDir(), "journal.sqlite")
	j, err := openJournal(filename)
	if err != nil {
		t.Fatal(err)
	}
	// Reconstruct the previous schema exactly for the fields the v4 migration owns.
	_, err = j.db.Exec(`DROP TABLE operation_logs; DROP TABLE log_runs; DROP TABLE journal_identity; DROP TABLE runner_artifacts;
 DROP TABLE workspace_transfers;
 ALTER TABLE workspaces DROP COLUMN transfer_birth_epoch;
 ALTER TABLE operations DROP COLUMN dispatch_started;
 ALTER TABLE operations DROP COLUMN docker_start_intent;
 ALTER TABLE volume_leases DROP COLUMN epoch;
 ALTER TABLE volume_leases DROP COLUMN source_hash;
 PRAGMA user_version=3;`)
	if err != nil {
		t.Fatal(err)
	}
	j.db.Close()
	j, err = openJournal(filename)
	if err != nil {
		t.Fatal(err)
	}
	defer j.db.Close()
	if _, err = j.identity(context.Background()); err != nil {
		t.Fatal(err)
	}
	rows, err := j.db.Query(`PRAGMA table_info(operations)`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	found := 0
	for rows.Next() {
		var cid, notnull, pk int
		var name, kind string
		var defaultValue sql.NullString
		if err = rows.Scan(&cid, &name, &kind, &notnull, &defaultValue, &pk); err != nil {
			t.Fatal(err)
		}
		if name == "dispatch_started" || name == "docker_start_intent" {
			found++
			if defaultValue.String != "1" {
				t.Fatalf("legacy %s default became unsafe: %s", name, defaultValue.String)
			}
		}
	}
	if found != 2 {
		t.Fatal("migration lacks dispatch proof fields")
	}
}

func TestVersionSixMigrationRollsBackPartialDDLAndPreservesLegacyBirth(t *testing.T) {
	file := filepath.Join(t.TempDir(), "upgrade.sqlite")
	j, err := openJournal(file)
	if err != nil {
		t.Fatal(err)
	}
	identity, err := j.identity(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	_, err = j.db.Exec("DROP TABLE workspace_transfers; ALTER TABLE workspaces DROP COLUMN transfer_birth_epoch; CREATE TABLE workspace_transfers(dummy INTEGER); PRAGMA user_version=5;")
	if err != nil {
		t.Fatal(err)
	}
	j.db.Close()
	if j, err = openJournal(file); err == nil {
		j.db.Close()
		t.Fatal("conflicting transfer table was accepted")
	}
	raw, err := sql.Open("sqlite", file)
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	var schema, columns int
	if err = raw.QueryRow("PRAGMA user_version").Scan(&schema); err != nil {
		t.Fatal(err)
	}
	if err = raw.QueryRow("SELECT count(*) FROM pragma_table_info('workspaces') WHERE name='transfer_birth_epoch'").Scan(&columns); err != nil {
		t.Fatal(err)
	}
	if schema != 5 || columns != 0 {
		t.Fatalf("partial DDL leaked version=%d columns=%d", schema, columns)
	}
	if _, err = raw.Exec("DROP TABLE workspace_transfers"); err != nil {
		t.Fatal(err)
	}
	j, err = openJournal(file)
	if err != nil {
		t.Fatal(err)
	}
	defer j.db.Close()
	after, err := j.identity(context.Background())
	if err != nil || after != identity {
		t.Fatal("journal lineage changed after migration")
	}
	if err = j.db.QueryRow("PRAGMA user_version").Scan(&schema); err != nil || schema != 6 {
		t.Fatalf("migration did not finish: %d %v", schema, err)
	}
}
