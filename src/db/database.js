'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const config = require('../config');

let db = null;

/**
 * Older databases have an operation_logs CHECK constraint without 'delete'.
 * SQLite cannot alter a CHECK constraint, so rebuild the table from schema.sql,
 * keeping every row. Atomic and a no-op once the constraint allows 'delete'.
 */
function migrateOperationLogsActions(database, schema) {
  const { sql } = database
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'operation_logs'")
    .get();
  if (sql.includes("'delete'")) return;

  database.transaction(() => {
    database.exec(`
      DROP INDEX IF EXISTS idx_operation_logs_created;
      DROP INDEX IF EXISTS idx_operation_logs_conference;
      ALTER TABLE operation_logs RENAME TO operation_logs_legacy;
    `);
    database.exec(schema);
    database.exec(`
      INSERT INTO operation_logs (id, conference_id, user_id, action, before_data, after_data, created_at)
        SELECT id, conference_id, user_id, action, before_data, after_data, created_at
        FROM operation_logs_legacy;
      DROP TABLE operation_logs_legacy;
    `);
  })();
}

/** Older databases don't allow 'tagging' suggestions; rebuild the table from schema.sql, keeping every row. */
function migrateSuggestionKinds(database, schema) {
  const row = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'suggestions'").get();
  if (!row || row.sql.includes("'tagging'")) return;
  const columns = 'id, kind, conference_id, payload, source, evidence, fingerprint, status, created_by, created_at, resolved_by, resolved_at';
  database.transaction(() => {
    database.exec(`
      DROP INDEX IF EXISTS idx_suggestions_status;
      DROP INDEX IF EXISTS idx_suggestions_fingerprint;
      ALTER TABLE suggestions RENAME TO suggestions_legacy;
    `);
    database.exec(schema);
    database.exec(`INSERT INTO suggestions (${columns}) SELECT ${columns} FROM suggestions_legacy; DROP TABLE suggestions_legacy;`);
  })();
}

/**
 * Open (or create) the SQLite database and apply schema.
 * @returns {import('better-sqlite3').Database}
 */
function getDb() {
  if (db) return db;

  const dir = path.dirname(config.dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  db = new Database(config.dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  const schemaPath = path.join(__dirname, 'schema.sql');
  const schema = fs.readFileSync(schemaPath, 'utf8');
  db.exec(schema);

  // Backfill migrations for existing databases: add 'website' and 'tag' columns if missing
  try {
    const info = db.prepare("PRAGMA table_info('conferences')").all();
    const cols = info.map((r) => r.name);
    if (!cols.includes('website')) {
      // Add website column with a safe default
      db.prepare("ALTER TABLE conferences ADD COLUMN website TEXT NOT NULL DEFAULT ''").run();
    }
    if (!cols.includes('tag')) {
      // Add tag column (identifier) to help reliably group recurring conferences
      db.prepare("ALTER TABLE conferences ADD COLUMN tag TEXT NOT NULL DEFAULT ''").run();
    }
    if (!cols.includes('areas')) {
      // Research areas of a conference, comma separated
      db.prepare("ALTER TABLE conferences ADD COLUMN areas TEXT NOT NULL DEFAULT ''").run();
    }
    for (const table of ['users', 'account_applications']) {
      const columns = db.prepare(`PRAGMA table_info('${table}')`).all().map((r) => r.name);
      if (!columns.includes('notify_email')) {
        db.prepare(`ALTER TABLE ${table} ADD COLUMN notify_email INTEGER NOT NULL DEFAULT 1`).run();
      }
    }
    migrateOperationLogsActions(db, schema);
    migrateSuggestionKinds(db, schema);
    reconcileTagAreas(db);
    migrateLanLogin(db, schema);
  } catch (e) {
    // Migration failures should not crash startup; log and continue
    console.error('DB migration check failed:', e && e.message ? e.message : e);
  }

  return db;
}

/**
 * Records sharing a tag share their areas. Records saved before that rule may
 * differ, so give them the union rather than lose anything. No-op once they agree.
 */
function reconcileTagAreas(database) {
  const tags = database
    .prepare(`SELECT tag FROM conferences WHERE tag <> '' GROUP BY tag HAVING COUNT(DISTINCT areas) > 1`)
    .all();
  const select = database.prepare('SELECT areas FROM conferences WHERE tag = ? ORDER BY id');
  const update = database.prepare('UPDATE conferences SET areas = ? WHERE tag = ?');
  database.transaction(() => {
    for (const { tag } of tags) {
      const areas = new Set(select.all(tag).flatMap((r) => r.areas.split(',').filter(Boolean)));
      update.run([...areas].slice(0, 10).join(','), tag);
    }
  })();
}

/**
 * The first LAN login stored a token hash. Signers replaced it, and an old token
 * can't be turned into a key pair, so drop it: an admin issues a signer again.
 */
function migrateLanLogin(database, schema) {
  const columns = database.prepare("PRAGMA table_info('lan_login')").all().map((r) => r.name);
  if (!columns.includes('token_hash')) return;
  database.exec('DROP TABLE lan_login');
  database.exec(schema);
}

/** Close the database connection (for tests / shutdown). */
function closeDb() {
  if (db) {
    db.close();
    db = null;
  }
}

/**
 * Delete operation logs older than retention period.
 * @param {number} [days]
 * @returns {number} number of deleted rows
 */
function purgeOldLogs(days = config.logRetentionDays) {
  const database = getDb();
  const result = database
    .prepare(
      `DELETE FROM operation_logs
       WHERE created_at < datetime('now', ?)`
    )
    .run(`-${days} days`);
  return result.changes;
}

module.exports = {
  getDb,
  closeDb,
  purgeOldLogs,
};
