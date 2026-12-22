import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const databaseName = "inf8n.sqlite";

export function openStorage(dataDir: string) {
  const path = join(dataDir, databaseName);
  if (!existsSync(path)) throw new Error("Data directory not initialized; run init first");
  const db = new DatabaseSync(path, { timeout: 5000 });
  try {
    db.exec("PRAGMA synchronous = FULL; BEGIN IMMEDIATE");
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (version === 1) {
      db.exec(`
        CREATE TABLE revisions (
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
        ) STRICT;
        PRAGMA user_version = 2;
      `);
    } else if (version !== 2) {
      throw new Error("Data directory not initialized or schema unsupported");
    }
    db.exec("COMMIT");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function digest(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function workspaceAccess(db: DatabaseSync, token: string, workspace: string) {
  const grant = db.prepare(`
    SELECT t.id AS tokenId, w.id AS workspaceId, t.role, g.access
    FROM tokens t
    LEFT JOIN workspaces w ON w.name = ?
    LEFT JOIN workspace_grants g ON g.workspace_id = w.id AND g.token_id = t.id
    WHERE t.token_hash = ?
  `).get(workspace, digest(token));
  if (!grant) return null;
  const admin = grant.role === "admin";
  return {
    tokenId: Number(grant.tokenId),
    workspaceId: grant.workspaceId && (admin || grant.access) ? Number(grant.workspaceId) : null,
    writable: admin || (grant.role === "agent" && grant.access === "rw"),
  };
}

export function listWorkspaces(db: DatabaseSync, token: string) {
  const identity = db.prepare("SELECT id, role FROM tokens WHERE token_hash = ?")
    .get(digest(token));
  if (!identity) return null;

  const rows = identity.role === "admin"
    ? db.prepare("SELECT name, 'rw' AS access, 1 AS can_publish FROM workspaces ORDER BY name").all()
    : db.prepare(`
        SELECT w.name, g.access, g.can_publish
        FROM workspace_grants g JOIN workspaces w ON w.id = g.workspace_id
        WHERE g.token_id = ? ORDER BY w.name
      `).all(identity.id!);

  return rows.map(({ name, access, can_publish }) => ({
    name, access, publish: can_publish === 1,
  }));
}

export function initialize(dataDir: string) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dataDir, databaseName), { timeout: 5000 });
  try {
    db.exec("PRAGMA journal_mode = WAL; BEGIN IMMEDIATE");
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
    const ws = db.prepare("INSERT INTO workspaces(name) VALUES (?)").run(workspace);
    const issue = db.prepare("INSERT INTO tokens(role, token_hash) VALUES (?, ?)");
    const adminToken = "inf8n_" + randomBytes(32).toString("base64url");
    const agentToken = "inf8n_" + randomBytes(32).toString("base64url");
    issue.run("admin", digest(adminToken));
    const agent = issue.run("agent", digest(agentToken));
    db.prepare("INSERT INTO workspace_grants(token_id, workspace_id, access) VALUES (?, ?, 'rw')")
      .run(agent.lastInsertRowid, ws.lastInsertRowid);
    db.exec("COMMIT");
    return { workspace, adminToken, agentToken };
  } finally {
    db.close(); // SQLite rolls back any uncommitted transaction on close.
  }
}
