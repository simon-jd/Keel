"""Load the B4.2 tables from a local DuckDB build of the public SponsorAtlas marts.

Run setup.sql first (it creates the empty tables, the semantic view, the agent and the MCP server), then load:

    python load.py setup --sql setup.sql                          # runs setup.sql statement by statement
    python load.py export --marts <marts.duckdb> --out <dir>      # Parquet files + manifest.json (no network)
    python load.py upload --out <dir>                             # PUT + COPY INTO, row-count check, suspend

Needs duckdb, pyarrow and snowflake-connector-python. `upload` reads HOLDFAST_SNOWFLAKE_ACCOUNT, HOLDFAST_SNOWFLAKE_USER
and HOLDFAST_SNOWFLAKE_KEY_FILE (key-pair authentication; the key is never printed), and optionally
HOLDFAST_SNOWFLAKE_{ROLE,WAREHOUSE,DATABASE,SCHEMA}. Only the public marts are read: labor condition applications,
employers, occupations, geography and BLS wage benchmarks.
"""
import argparse
import hashlib
import json
import os
import sys
from pathlib import Path

# Column subsets of the marts, in the order of the tables in setup.sql.
EXPORTS = {
    "LCA_CASE": """
        SELECT case_number, case_status, is_certified, visa_class, job_title, employer_id, source_employer_name,
               occupation_key, soc_code, geography_key, worksite_state, CAST(fiscal_year AS INTEGER) AS fiscal_year,
               CAST(decision_date AS DATE) AS decision_date, wage_unit, CAST(annual_wage AS DECIMAL(24,2)) AS annual_wage,
               CAST(worker_positions AS INTEGER) AS worker_positions
        FROM MARTS.fact_lca_case""",
    "EMPLOYER": """
        SELECT employer_id, employer_name, city, state FROM MARTS.dim_employer WHERE is_current""",
    "OCCUPATION": """
        SELECT occupation_key, soc_code, soc_title, major_title, soc_vintage FROM MARTS.dim_occupation""",
    "GEOGRAPHY": """
        SELECT geography_key, state_code, geography_title, geography_level, cbsa_title FROM MARTS.dim_geography""",
    "WAGE_BENCHMARK": """
        SELECT occupation_key, geography_key, soc_code, area_title, CAST(survey_year AS INTEGER) AS survey_year,
               CAST(annual_median_wage AS DECIMAL(24,2)) AS annual_median_wage,
               CAST(annual_p25_wage AS DECIMAL(24,2)) AS annual_p25_wage,
               CAST(annual_p75_wage AS DECIMAL(24,2)) AS annual_p75_wage,
               CAST(total_employment AS BIGINT) AS total_employment
        FROM MARTS.fact_wage_benchmark
        WHERE occupation_key IS NOT NULL AND geography_key IS NOT NULL
        QUALIFY ROW_NUMBER() OVER (PARTITION BY occupation_key, geography_key, survey_year
                                   ORDER BY total_employment DESC NULLS LAST, source_row_number) = 1""",
}
KEYS = {"LCA_CASE": ["case_number"], "EMPLOYER": ["employer_id"], "OCCUPATION": ["occupation_key"],
        "GEOGRAPHY": ["geography_key"], "WAGE_BENCHMARK": ["occupation_key", "geography_key", "survey_year"]}


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def export(marts: Path, out: Path) -> dict:
    import duckdb
    out.mkdir(parents=True, exist_ok=True)
    con = duckdb.connect(str(marts), read_only=True)
    manifest = {"source": {"file": marts.name, "sha256": sha256(marts)}, "tables": {}}
    try:
        for table, query in EXPORTS.items():
            keys = ", ".join(KEYS[table])
            dup = con.execute(f"SELECT COUNT(*) FROM (SELECT {keys} FROM ({query}) GROUP BY {keys} HAVING COUNT(*) > 1)").fetchone()[0]
            if dup:
                raise SystemExit(f"{table}: {dup} duplicate keys")
            target = out / f"{table.lower()}.parquet"
            con.execute(f"COPY ({query}) TO '{target}' (FORMAT PARQUET, COMPRESSION ZSTD)")
            rows = con.execute(f"SELECT COUNT(*) FROM read_parquet('{target}')").fetchone()[0]
            manifest["tables"][table] = {"file": target.name, "rows": rows, "sha256": sha256(target)}
    finally:
        con.close()
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    return manifest


def connect(tag: str):
    import snowflake.connector
    env = os.environ
    return snowflake.connector.connect(
        account=env["HOLDFAST_SNOWFLAKE_ACCOUNT"], user=env["HOLDFAST_SNOWFLAKE_USER"],
        private_key_file=env["HOLDFAST_SNOWFLAKE_KEY_FILE"], authenticator="SNOWFLAKE_JWT",
        role=env.get("HOLDFAST_SNOWFLAKE_ROLE", "HOLDFAST_ROLE"), warehouse=env.get("HOLDFAST_SNOWFLAKE_WAREHOUSE", "HOLDFAST_WH"),
        database=env.get("HOLDFAST_SNOWFLAKE_DATABASE", "HOLDFAST_B42"), schema=env.get("HOLDFAST_SNOWFLAKE_SCHEMA", "PUBLIC"),
        session_parameters={"QUERY_TAG": tag})


def suspend(con) -> None:
    try:
        con.cursor().execute(f"ALTER WAREHOUSE {os.environ.get('HOLDFAST_SNOWFLAKE_WAREHOUSE', 'HOLDFAST_WH')} SUSPEND")
    except Exception:  # already suspended
        pass


def setup(sql: Path) -> dict:
    con = connect("holdfast-b42-setup")
    done = []
    try:
        for cur in con.execute_string(sql.read_text(), remove_comments=True):
            done.append(" ".join(cur.query.split())[:80])
    finally:
        suspend(con)
        con.close()
    return {"statements": len(done), "executed": done}


def upload(out: Path) -> dict:
    manifest = json.loads((out / "manifest.json").read_text())
    con = connect("holdfast-b42-load")
    loaded = {}
    try:
        cur = con.cursor()
        for table, item in manifest["tables"].items():
            path = (out / item["file"]).resolve()
            if sha256(path) != item["sha256"]:
                raise SystemExit(f"{table}: file changed since export")
            cur.execute(f"TRUNCATE TABLE {table}")
            cur.execute(f"REMOVE @%{table}")
            cur.execute(f"PUT 'file://{path}' @%{table} AUTO_COMPRESS=FALSE OVERWRITE=TRUE")
            cur.execute(f"COPY INTO {table} FROM @%{table} FILE_FORMAT=(TYPE=PARQUET) MATCH_BY_COLUMN_NAME=CASE_INSENSITIVE PURGE=TRUE")
            count = cur.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            if count != item["rows"]:
                raise SystemExit(f"{table}: loaded {count} rows, exported {item['rows']}")
            loaded[table] = count
    finally:
        suspend(con)
        con.close()
    return loaded


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    e = sub.add_parser("export"); e.add_argument("--marts", type=Path, required=True); e.add_argument("--out", type=Path, required=True)
    u = sub.add_parser("upload"); u.add_argument("--out", type=Path, required=True)
    s = sub.add_parser("setup"); s.add_argument("--sql", type=Path, required=True)
    args = parser.parse_args(argv)
    if args.command == "export":
        result = export(args.marts, args.out)
    elif args.command == "upload":
        result = upload(args.out)
    else:
        result = setup(args.sql)
    json.dump(result, sys.stdout, indent=2)
    print()
    return 0


if __name__ == "__main__":
    sys.exit(main())
