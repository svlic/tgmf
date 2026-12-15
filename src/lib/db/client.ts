import Database from "better-sqlite3";
import { dirname, isAbsolute, resolve } from "node:path";
import { mkdirSync } from "node:fs";
import { getBaseEnv } from "@/lib/env";
import { schemaStatements } from "@/lib/db/schema";
import { ADAPTIVE_FLOOD_BACKOFF_MAX_MS } from "@/lib/telegram/flood-wait";

function resolveDatabasePath() {
  const { DATABASE_URL } = getBaseEnv();

  if (DATABASE_URL === ":memory:") {
    return DATABASE_URL;
  }

  return isAbsolute(DATABASE_URL)
    ? DATABASE_URL
    : resolve(/*turbopackIgnore: true*/ process.cwd(), DATABASE_URL);
}

let database: Database.Database | null = null;

type TableInfoRow = {
  name: string;
};

function ensureColumn(db: Database.Database, tableName: string, columnName: string, definition: string) {
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all() as TableInfoRow[];
  if (!columns.some((column) => column.name === columnName)) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${definition}`);
  }
}

function runCompatibilityMigrations(db: Database.Database) {
  ensureColumn(db, "telegram_accounts", "flood_wait_until", "flood_wait_until TEXT");
  ensureColumn(db, "telegram_accounts", "pacing_hold_until", "pacing_hold_until TEXT");
  ensureColumn(db, "telegram_accounts", "read_recovery_at", "read_recovery_at TEXT");
  ensureColumn(db, "telegram_accounts", "read_interval_ms", "read_interval_ms INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "telegram_accounts", "adaptive_interval_ms", "adaptive_interval_ms INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "sync_jobs", "allowed_media_types", "allowed_media_types TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "sync_jobs", "keyword_whitelist", "keyword_whitelist TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "sync_jobs", "keyword_blacklist", "keyword_blacklist TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "sync_jobs", "regex_whitelist", "regex_whitelist TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "sync_jobs", "regex_blacklist", "regex_blacklist TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "sync_jobs", "selection", "selection TEXT NOT NULL DEFAULT 'range'");
  ensureColumn(db, "sync_jobs", "search_query", "search_query TEXT");
  ensureColumn(db, "sync_jobs", "local_skips", "local_skips INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "sync_jobs", "send_attempts", "send_attempts INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "sync_jobs", "forward_attempts", "forward_attempts INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "sync_jobs", "forward_confirmed", "forward_confirmed INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "sync_jobs", "forward_unmapped", "forward_unmapped INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "sync_jobs", "flood_wait_events", "flood_wait_events INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "sync_jobs", "last_send_attempt_at", "last_send_attempt_at TEXT");
  ensureColumn(db, "sync_jobs", "retry_after", "retry_after TEXT");
  ensureColumn(db, "sync_jobs", "consecutive_transient_errors", "consecutive_transient_errors INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "sync_jobs", "run_started_at", "run_started_at TEXT");
  ensureColumn(db, "sync_jobs", "runtime_ms", "runtime_ms INTEGER");

  db.transaction(() => {
    // Legacy jobs have no pause history. Start measuring open runs at migration.
    db.prepare(`UPDATE sync_jobs SET run_started_at = ?, runtime_ms = 0
      WHERE status = 'running' AND run_started_at IS NULL`).run(new Date().toISOString());
    // Web controls and worker retries change status through separate SQL paths.
    db.exec(`CREATE TRIGGER IF NOT EXISTS sync_jobs_runtime AFTER UPDATE OF status ON sync_jobs
      WHEN (OLD.status = 'running') != (NEW.status = 'running')
      BEGIN
        UPDATE sync_jobs SET
          run_started_at = CASE WHEN NEW.status = 'running' THEN NEW.updated_at END,
          runtime_ms = COALESCE(OLD.runtime_ms, 0) + CASE WHEN OLD.status = 'running' THEN
            MAX(0, ROUND((unixepoch(NEW.updated_at, 'subsec') - unixepoch(OLD.run_started_at, 'subsec')) * 1000))
            ELSE 0 END
        WHERE id = NEW.id;
      END`);
    db.prepare(
      `UPDATE message_transfer_records
       SET status = 'warn'
       WHERE status = 'skipped' AND error_reason = 'Telegram did not return a target message id'`,
    ).run();
    db.prepare(
      `UPDATE sync_jobs
       SET last_error_code = NULL, last_error_message = NULL
       WHERE last_error_code = 'message_transfer_warn'
         AND last_error_message = 'Telegram did not return a target message id'`,
    ).run();
    // Clamp any legacy over-inflated adaptive pacing (e.g. from linear waitMs * 0.1) on startup.
    db.prepare(
      `UPDATE telegram_accounts
       SET adaptive_interval_ms = ?
       WHERE adaptive_interval_ms > ?`,
    ).run(ADAPTIVE_FLOOD_BACKOFF_MAX_MS, ADAPTIVE_FLOOD_BACKOFF_MAX_MS);
  })();
}

export function getDb() {
  if (!database) {
    const databasePath = resolveDatabasePath();

    if (databasePath !== ":memory:") {
      mkdirSync(dirname(databasePath), { recursive: true });
    }

    database = new Database(databasePath);
    database.pragma("journal_mode = WAL");
    database.pragma("foreign_keys = ON");
    database.pragma("cache_size = -1024");
    database.pragma("temp_store = FILE");
    database.pragma("mmap_size = 0");

    for (const statement of schemaStatements) {
      database.exec(statement);
    }
    runCompatibilityMigrations(database);
  }

  return database;
}
