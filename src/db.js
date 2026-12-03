import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export function openDatabase(filename) {
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(filename)
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS audit_events (
      id INTEGER PRIMARY KEY,
      occurred_at INTEGER NOT NULL,
      request_id TEXT,
      tenant_id TEXT,
      user_id TEXT,
      action TEXT NOT NULL,
      resource_id TEXT,
      outcome TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS audit_time ON audit_events(occurred_at);
  `)
  return db
}

// 事务回调只做同步数据库操作，文件和网络处理在事务外完成。
export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function audit(db, { requestId, tenantId, userId, action, resourceId, outcome }) {
  db.prepare(`INSERT INTO audit_events(occurred_at, request_id, tenant_id, user_id, action, resource_id, outcome)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(Date.now(), requestId ?? null, tenantId ?? null, userId ?? null,
    action, resourceId ?? null, outcome)
}

export function pruneAudit(db, cutoff) {
  db.prepare('DELETE FROM audit_events WHERE occurred_at < ?').run(cutoff)
}

export function requireDatabaseMode(db, mode) {
  db.exec('CREATE TABLE IF NOT EXISTS service_config (name TEXT PRIMARY KEY, value TEXT NOT NULL)')
  transaction(db, () => {
    db.prepare("INSERT OR IGNORE INTO service_config VALUES ('mode', ?)").run(mode)
    const { value } = db.prepare("SELECT value FROM service_config WHERE name = 'mode'").get()
    if (value !== mode) throw new Error('Development and production must use separate WORKSHOP_DATA_DIR values')
  })
}
