import os
import sqlite3
import unicodedata
from contextlib import closing, contextmanager
from pathlib import Path

DEFAULT_DB = Path(__file__).resolve().parent / "vomp.sqlite3"


def account_key(name):
    return unicodedata.normalize("NFKC", name).casefold()


@contextmanager
def database():
    with closing(sqlite3.connect(os.environ.get("VOMP_DB", DEFAULT_DB))) as connection:
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        with connection:
            yield connection


def initialize():
    with database() as db:
        db.executescript("""
            PRAGMA journal_mode = WAL;
            CREATE TABLE IF NOT EXISTS account (
                id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT NOT NULL,
                salt TEXT NOT NULL, password_hash TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
                salt TEXT NOT NULL, password_hash TEXT NOT NULL,
                role TEXT NOT NULL CHECK(role IN ('admin', 'member')), created_at INTEGER
            );
            CREATE UNIQUE INDEX IF NOT EXISTS single_admin ON users(role) WHERE role = 'admin';
            CREATE TABLE IF NOT EXISTS sessions (
                token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL,
                user_id INTEGER REFERENCES users(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS auth_attempts (
                scope TEXT NOT NULL, client_key TEXT NOT NULL, bucket INTEGER NOT NULL,
                attempts INTEGER NOT NULL, PRIMARY KEY(scope, client_key, bucket)
            );
            CREATE TABLE IF NOT EXISTS projects (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL,
                interval_seconds INTEGER NOT NULL, ssh_host TEXT, ssh_user TEXT,
                ssh_port INTEGER NOT NULL, agent_hash TEXT, agent_seen_at INTEGER,
                status TEXT NOT NULL DEFAULT 'pending', last_checked INTEGER,
                response_ms INTEGER, http_code INTEGER, check_message TEXT,
                next_check INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
                deploy_status TEXT, deploy_at INTEGER,
                owner_id INTEGER REFERENCES users(id), category TEXT,
                group_name TEXT, ssh_terminal_url TEXT,
                traffic_enabled INTEGER NOT NULL DEFAULT 0, traffic_enabled_at INTEGER,
                traffic_kind TEXT, traffic_message TEXT, description TEXT, links TEXT
            );
            CREATE TABLE IF NOT EXISTS incidents (
                id INTEGER PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                started_at INTEGER NOT NULL, resolved_at INTEGER
            );
            CREATE UNIQUE INDEX IF NOT EXISTS open_incidents ON incidents(project_id) WHERE resolved_at IS NULL;
            CREATE TABLE IF NOT EXISTS requests (
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                event_id TEXT NOT NULL, occurred_at INTEGER NOT NULL,
                method TEXT NOT NULL, route TEXT NOT NULL, status INTEGER NOT NULL,
                duration_ms REAL, PRIMARY KEY(project_id, event_id)
            );
            CREATE TABLE IF NOT EXISTS collector_heartbeats (
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                seen_at INTEGER NOT NULL, PRIMARY KEY(project_id, seen_at)
            );
            CREATE TABLE IF NOT EXISTS browser_visits (
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                revision INTEGER NOT NULL, minute INTEGER NOT NULL, visits INTEGER NOT NULL,
                PRIMARY KEY(project_id, revision, minute)
            );
            CREATE TABLE IF NOT EXISTS ssh_terminals (
                project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
                private_key TEXT NOT NULL, public_key TEXT NOT NULL, host_key TEXT
            );
            CREATE INDEX IF NOT EXISTS requests_by_time ON requests(project_id, occurred_at);
            CREATE INDEX IF NOT EXISTS due_projects ON projects(next_check);
        """)
        db.execute("BEGIN IMMEDIATE")
        version = db.execute("PRAGMA user_version").fetchone()[0]
        if version < 1:
            session_columns = {column["name"] for column in db.execute("PRAGMA table_info(sessions)")}
            if "user_id" not in session_columns:
                db.execute("ALTER TABLE sessions ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE CASCADE")
            project_columns = {column["name"] for column in db.execute("PRAGMA table_info(projects)")}
            for name, definition in (("owner_id", "INTEGER REFERENCES users(id)"),
                                     ("category", "TEXT"), ("group_name", "TEXT")):
                if name not in project_columns:
                    db.execute(f"ALTER TABLE projects ADD COLUMN {name} {definition}")

            legacy = db.execute("SELECT name, salt, password_hash FROM account WHERE id = 1").fetchone()
            if legacy:
                admin_id = db.execute("""
                    INSERT INTO users(name, name_key, salt, password_hash, role)
                    VALUES (?, ?, ?, ?, 'admin') RETURNING id
                """, (legacy["name"], account_key(legacy["name"]), legacy["salt"], legacy["password_hash"])).fetchone()[0]
                db.execute("UPDATE sessions SET user_id = ? WHERE user_id IS NULL", (admin_id,))
                db.execute("UPDATE projects SET owner_id = ? WHERE owner_id IS NULL", (admin_id,))
        if version < 2:
            project_columns = {column["name"] for column in db.execute("PRAGMA table_info(projects)")}
            if "ssh_terminal_url" not in project_columns:
                db.execute("ALTER TABLE projects ADD COLUMN ssh_terminal_url TEXT")
            db.execute("PRAGMA user_version = 2")
        if version < 3:
            project_columns = {column["name"] for column in db.execute("PRAGMA table_info(projects)")}
            for name, definition in (("traffic_enabled", "INTEGER NOT NULL DEFAULT 0"),
                                     ("traffic_enabled_at", "INTEGER"), ("traffic_kind", "TEXT"),
                                     ("traffic_message", "TEXT")):
                if name not in project_columns:
                    db.execute(f"ALTER TABLE projects ADD COLUMN {name} {definition}")
            # Nginx 기본 기록에는 응답시간이 없으므로 비어 있는 값을 허용한다.
            if any(column["name"] == "duration_ms" and column["notnull"]
                   for column in db.execute("PRAGMA table_info(requests)")):
                db.execute("""
                    CREATE TABLE requests_new (
                        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                        event_id TEXT NOT NULL, occurred_at INTEGER NOT NULL,
                        method TEXT NOT NULL, route TEXT NOT NULL, status INTEGER NOT NULL,
                        duration_ms REAL, PRIMARY KEY(project_id, event_id)
                    )""")
                db.execute("""INSERT INTO requests_new SELECT project_id, event_id, occurred_at, method, route,
                              status, duration_ms FROM requests""")
                db.execute("DROP TABLE requests")
                db.execute("ALTER TABLE requests_new RENAME TO requests")
                db.execute("CREATE INDEX requests_by_time ON requests(project_id, occurred_at)")
            db.execute("PRAGMA user_version = 3")
        if version < 4:
            project_columns = {column["name"] for column in db.execute("PRAGMA table_info(projects)")}
            for name in ("description", "links"):
                if name not in project_columns:
                    db.execute(f"ALTER TABLE projects ADD COLUMN {name} TEXT")
            db.execute("PRAGMA user_version = 4")
        if version < 5:
            for name, definition in (
                ("probe_revision", "INTEGER NOT NULL DEFAULT 0"),
                ("traffic_discovery", "TEXT"),
                ("traffic_address", "TEXT"),
                ("traffic_scope", "TEXT"),
                ("traffic_auto", "INTEGER NOT NULL DEFAULT 1"),
                ("traffic_since", "INTEGER NOT NULL DEFAULT 0"),
            ):
                db.execute(f"ALTER TABLE projects ADD COLUMN {name} {definition}")
            db.execute("ALTER TABLE ssh_terminals ADD COLUMN verified_ip TEXT")
            db.execute("ALTER TABLE incidents ADD COLUMN end_reason TEXT")
            db.execute("UPDATE projects SET traffic_auto = 0 WHERE traffic_enabled = 0 AND traffic_enabled_at IS NOT NULL")
            db.execute("PRAGMA user_version = 5")
        if version < 6:
            db.execute("ALTER TABLE projects ADD COLUMN backend_url TEXT")
            db.execute("PRAGMA user_version = 6")
        db.execute("CREATE INDEX IF NOT EXISTS projects_by_owner ON projects(owner_id, created_at)")
