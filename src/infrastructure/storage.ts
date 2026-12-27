import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createIndex } from "./indexing.ts";
import { summarizeRevisions } from "./revision-summary.ts";
import { ApiError } from "../shared/validation.ts";

const databaseName = "inf8n.sqlite";

// init creates schema 1. Each entry upgrades one version, in order.
const migrations = [
  `CREATE TABLE revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      parent INTEGER NOT NULL,
      token_id INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      message TEXT NOT NULL
    ) STRICT;
    CREATE TABLE file_revisions (
      workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
      path TEXT NOT NULL,
      version INTEGER NOT NULL REFERENCES revisions(id),
      hash TEXT, type TEXT, size INTEGER,
      PRIMARY KEY (workspace_id, path, version)
    ) STRICT;
    CREATE TABLE current_files (
      workspace_id INTEGER NOT NULL,
      path TEXT NOT NULL,
      version INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, path),
      FOREIGN KEY (workspace_id, path, version)
        REFERENCES file_revisions(workspace_id, path, version)
    ) STRICT;`,
  `ALTER TABLE tokens ADD COLUMN revoked_at TEXT;
    CREATE VIEW active_tokens AS
      SELECT id, name, role, token_hash FROM tokens WHERE revoked_at IS NULL;`,
  `CREATE TABLE path_rules (
      workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
      path TEXT NOT NULL,
      scope TEXT NOT NULL CHECK (scope IN ('exact', 'subtree')),
      mode TEXT NOT NULL CHECK (mode IN ('protected', 'append-only')),
      PRIMARY KEY (workspace_id, path, scope)
    ) STRICT;`,
  `CREATE INDEX changes_by_revision ON file_revisions(version, workspace_id, path);`,
  `ALTER TABLE revisions ADD COLUMN summary TEXT;
    CREATE VIEW revision_changes AS
    SELECT f.workspace_id, f.path, f.version, f.type, f.size,
      CASE
        WHEN f.hash IS NULL THEN 'deleted'
        WHEN (SELECT old.hash FROM file_revisions old
              WHERE old.workspace_id = f.workspace_id AND old.path = f.path
                AND old.version < f.version ORDER BY old.version DESC LIMIT 1) IS NULL
          THEN 'created'
        ELSE 'modified'
      END AS kind
    FROM file_revisions f;
    ${summarizeRevisions};`,
  createIndex,
  `CREATE TABLE publications (
      slug TEXT PRIMARY KEY,
      workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
      path TEXT NOT NULL,
      rev INTEGER NOT NULL REFERENCES revisions(id),
      title TEXT NOT NULL,
      token_id INTEGER NOT NULL REFERENCES tokens(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      revoked_at TEXT
    ) STRICT;`,
  // Keep historical foreign keys and never recycle a deleted workspace's ID.
  `ALTER TABLE workspaces RENAME TO workspace_records;
    ALTER TABLE workspace_records ADD COLUMN deleted_name TEXT;
    CREATE VIEW workspaces AS
      SELECT id, name FROM workspace_records WHERE deleted_name IS NULL;`,
  `CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      token_id INTEGER NOT NULL REFERENCES tokens(id),
      base_rev INTEGER NOT NULL,
      task TEXT,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    ) STRICT;
    CREATE INDEX sessions_by_token ON sessions(token_id);
    CREATE INDEX sessions_by_expires ON sessions(expires_at);

    CREATE TABLE session_staging (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      workspace_id INTEGER NOT NULL REFERENCES workspace_records(id),
      workspace TEXT NOT NULL,
      path TEXT NOT NULL,
      type TEXT,
      bytes BLOB,
      unresolved_conflict INTEGER NOT NULL DEFAULT 0 CHECK (unresolved_conflict IN (0, 1)),
      conflict_reason TEXT CHECK (
        conflict_reason IS NULL OR conflict_reason IN ('modified', 'deleted', 'recreated', 'path_conflict', 'workspace_replaced')
      ),
      conflict_base_version INTEGER,
      PRIMARY KEY (session_id, workspace_id, path)
    ) STRICT;

    CREATE TABLE idempotency_keys (
      token_id INTEGER NOT NULL REFERENCES tokens(id),
      operation TEXT NOT NULL CHECK (operation IN ('commit', 'publish')),
      key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      message_hash TEXT,
      response_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (token_id, operation, key)
    ) STRICT;
    CREATE INDEX idempotency_by_created ON idempotency_keys(created_at);`,
  `CREATE TABLE token_capabilities (
      token_id INTEGER NOT NULL REFERENCES tokens(id) ON DELETE CASCADE,
      workspace_id INTEGER NOT NULL REFERENCES workspace_records(id),
      capability TEXT NOT NULL CHECK (capability IN ('publish')),
      PRIMARY KEY (token_id, workspace_id, capability)
    ) STRICT;

    INSERT INTO token_capabilities(token_id, workspace_id, capability)
      SELECT g.token_id, g.workspace_id, 'publish'
      FROM workspace_grants g
      JOIN tokens t ON t.id = g.token_id
      WHERE g.can_publish = 1 AND g.access = 'rw' AND t.role = 'agent';

    CREATE TABLE workspace_grants_new (
      token_id INTEGER NOT NULL REFERENCES tokens(id) ON DELETE CASCADE,
      workspace_id INTEGER NOT NULL REFERENCES workspace_records(id),
      access TEXT NOT NULL CHECK (access IN ('ro', 'rw')),
      PRIMARY KEY (token_id, workspace_id)
    ) STRICT;

    INSERT INTO workspace_grants_new(token_id, workspace_id, access)
      SELECT token_id, workspace_id, access FROM workspace_grants;
    DROP TABLE workspace_grants;
    ALTER TABLE workspace_grants_new RENAME TO workspace_grants;

    CREATE TABLE audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      event TEXT NOT NULL CHECK (
        event IN ('start', 'run', 'push', 'pull', 'token_create', 'token_update', 'token_revoke')
      ),
      transport TEXT NOT NULL CHECK (transport IN ('rest', 'mcp', 'local')),
      token_id INTEGER REFERENCES tokens(id),
      token_name TEXT,
      session_id TEXT,
      duration_ms INTEGER NOT NULL,
      status TEXT NOT NULL,
      error_name TEXT,
      source_bytes INTEGER,
      output_bytes INTEGER,
      rpc_count INTEGER,
      committed_rev INTEGER,
      task_present INTEGER CHECK (task_present IS NULL OR task_present IN (0, 1)),
      task_bytes INTEGER,
      task_preview TEXT,
      methods_json TEXT,
      rpc_errors_json TEXT,
      reads_json TEXT,
      reads_truncated INTEGER CHECK (reads_truncated IS NULL OR reads_truncated IN (0, 1)),
      details_json TEXT
    ) STRICT;
    CREATE INDEX audit_by_ts ON audit_events(ts DESC, id DESC);
    CREATE INDEX audit_by_token ON audit_events(token_id, id DESC);
    CREATE INDEX audit_by_session ON audit_events(session_id, id DESC);
    CREATE INDEX audit_by_event ON audit_events(event, id DESC);`,
  // Do not infer trust from legacy content or authorship.
  `CREATE TABLE sdk_trusted_versions (
    workspace_id INTEGER NOT NULL REFERENCES workspace_records(id),
    path TEXT NOT NULL,
    version INTEGER NOT NULL REFERENCES revisions(id),
    PRIMARY KEY (workspace_id, path, version)
  ) STRICT;
  CREATE TABLE sdk_helper_cache (
    hash TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('text','markdown','binary')),
    deps_hash TEXT NOT NULL,
    exports_json TEXT, summary TEXT, error TEXT,
    PRIMARY KEY (hash, type, deps_hash)
  ) STRICT;`,
  `CREATE TABLE token_capabilities_new (
    token_id INTEGER NOT NULL REFERENCES tokens(id) ON DELETE CASCADE,
    workspace_id INTEGER NOT NULL REFERENCES workspace_records(id),
    capability TEXT NOT NULL CHECK (capability IN ('publish', 'sdk')),
    PRIMARY KEY (token_id, workspace_id, capability)
  ) STRICT;
  INSERT INTO token_capabilities_new(token_id, workspace_id, capability)
    SELECT token_id, workspace_id, capability FROM token_capabilities;
  DROP TABLE token_capabilities;
  ALTER TABLE token_capabilities_new RENAME TO token_capabilities;`,
];
export const currentSchemaVersion = migrations.length + 1;

export function openStorage(dataDir: string, beforeCommit?: (db: DatabaseSync) => void) {
  const path = join(dataDir, databaseName);
  if (!existsSync(path)) throw new Error("Data directory not initialized; run init first");
  const db = new DatabaseSync(path, { timeout: 5000 });
  try {
    db.exec("PRAGMA synchronous = FULL");
    transaction(db, () => {
      const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
      if (version < 1 || version > currentSchemaVersion) {
        throw new Error("Data directory not initialized or schema unsupported");
      }
      for (const migration of migrations.slice(version - 1)) {
        if (typeof migration === "string") db.exec(migration);
        else migration(db);
      }
      // A rejected local admin command must also roll back pending migrations.
      beforeCommit?.(db);
      if (version <= migrations.length) db.exec(`PRAGMA user_version = ${currentSchemaVersion}`);
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function digest(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

// Search uses rollback to discard scratch FTS tables. Overlay edits instead
// retain their TEMP changes, without taking a write lock on the main database.
export function readView<T>(db: DatabaseSync, fn: () => T, mode: "scratch" | "overlay" = "scratch") {
  return atomic(db, fn, "BEGIN", mode === "overlay" ? "COMMIT" : "ROLLBACK");
}

export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  return atomic(db, fn, "BEGIN IMMEDIATE", "COMMIT");
}

function atomic<T>(db: DatabaseSync, fn: () => T, begin: string, finish: string): T {
  db.exec(begin);
  try {
    const result = fn();
    db.exec(finish);
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function issueToken(db: DatabaseSync, role: "admin" | "agent" | "reader", name: string) {
  const token = "inf8n_" + randomBytes(32).toString("base64url");
  const result = db.prepare(`
    INSERT INTO tokens(name, role, token_hash) VALUES (?, ?, ?) ON CONFLICT(name) DO NOTHING
  `).run(name, role, digest(token));
  if (!result.changes) throw new ApiError(409, "TOKEN_NAME_EXISTS");
  return { id: Number(result.lastInsertRowid), token };
}

export function initialize(dataDir: string) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dataDir, databaseName), { timeout: 5000 });
  try {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; BEGIN IMMEDIATE");
    // Check under the write lock: concurrent init must never rotate credentials.
    if (db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
      throw new Error("Data directory already initialized or in use");
    }
    db.exec(`
      CREATE TABLE workspaces (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL UNIQUE
      ) STRICT;
      CREATE TABLE tokens (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        token_hash TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL CHECK (role IN ('admin', 'agent', 'reader'))
      ) STRICT;
      CREATE TABLE workspace_grants (
        token_id INTEGER NOT NULL REFERENCES tokens(id) ON DELETE CASCADE,
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
        access TEXT NOT NULL CHECK (access IN ('ro', 'rw')),
        can_publish INTEGER NOT NULL DEFAULT 0 CHECK (can_publish IN (0, 1)),
        PRIMARY KEY (token_id, workspace_id)
      ) STRICT;
      PRAGMA user_version = 1;
    `);
    const workspace = "default";
    db.prepare("INSERT INTO workspaces(name) VALUES (?)").run(workspace);
    const admin = issueToken(db, "admin", "admin");
    db.exec("COMMIT");
    return { workspace, adminToken: admin.token };
  } finally {
    db.close(); // SQLite rolls back any uncommitted transaction on close.
  }
}
