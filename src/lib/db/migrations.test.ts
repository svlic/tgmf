import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADAPTIVE_FLOOD_BACKOFF_MAX_MS } from "@/lib/telegram/flood-wait";

const tempDirectory = mkdtempSync(join(tmpdir(), "tgmf-migrations-"));
const databasePath = join(tempDirectory, "legacy.db");
process.env.DATABASE_URL = databasePath;
process.env.APP_ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef";

type TestDatabase = import("better-sqlite3").Database;

function tableColumns(db: TestDatabase, tableName: string) {
  return new Map(
    (db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string; dflt_value: string | null }>)
      .map((column) => [column.name, column]),
  );
}

describe("compatibility migrations", () => {
  let db: TestDatabase;

  beforeAll(async () => {
    const legacy = new Database(databasePath);
    legacy.exec(`
      CREATE TABLE telegram_accounts (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        phone_number TEXT NOT NULL,
        api_id_override TEXT,
        api_hash_override_encrypted TEXT,
        session_encrypted TEXT,
        login_state TEXT NOT NULL,
        login_hint TEXT,
        telegram_user_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_connected_at TEXT,
        adaptive_interval_ms INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE sync_jobs (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        source_channel_ref TEXT NOT NULL,
        target_channel_ref TEXT NOT NULL,
        start_message_id INTEGER NOT NULL,
        end_message_id INTEGER NOT NULL,
        job_order TEXT NOT NULL,
        mode TEXT NOT NULL,
        album_strategy TEXT NOT NULL,
        delay_seconds INTEGER NOT NULL,
        status TEXT NOT NULL,
        total_messages INTEGER NOT NULL,
        processed_messages INTEGER NOT NULL DEFAULT 0,
        succeeded_messages INTEGER NOT NULL DEFAULT 0,
        skipped_messages INTEGER NOT NULL DEFAULT 0,
        failed_messages INTEGER NOT NULL DEFAULT 0,
        next_message_id INTEGER,
        worker_id TEXT,
        last_error_code TEXT,
        last_error_message TEXT,
        cancel_requested_at TEXT,
        started_at TEXT,
        finished_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(account_id) REFERENCES telegram_accounts(id) ON DELETE RESTRICT
      );

      CREATE TABLE message_transfer_records (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        source_message_id INTEGER NOT NULL,
        target_message_id INTEGER,
        media_group_id TEXT,
        status TEXT NOT NULL,
        error_reason TEXT,
        processed_at TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY(job_id) REFERENCES sync_jobs(id) ON DELETE CASCADE
      );
    `);
    legacy.prepare(`INSERT INTO telegram_accounts (
      id, label, phone_number, login_state, created_at, updated_at, adaptive_interval_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      "acct_legacy", "Legacy", "+15550000000", "ready",
      "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", ADAPTIVE_FLOOD_BACKOFF_MAX_MS + 1,
    );
    legacy.prepare(`INSERT INTO sync_jobs (
      id, account_id, source_channel_ref, target_channel_ref, start_message_id, end_message_id,
      job_order, mode, album_strategy, delay_seconds, status, total_messages,
      last_error_code, last_error_message, started_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      "job_legacy", "acct_legacy", "@source", "@target", 1, 10,
      "asc", "forward", "full_group", 3, "running", 10,
      "message_transfer_warn", "Telegram did not return a target message id",
      "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z",
    );
    legacy.prepare(`INSERT INTO message_transfer_records (
      id, job_id, source_message_id, status, error_reason, processed_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      "rec_legacy", "job_legacy", 5, "skipped", "Telegram did not return a target message id",
      "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z",
    );
    legacy.close();

    const client = await import("@/lib/db/client");
    db = client.getDb();
  });

  afterAll(() => {
    db.close();
    rmSync(tempDirectory, { recursive: true, force: true });
  });

  it("adds missing columns with their defaults and runs legacy data migrations", () => {
    const accountColumns = tableColumns(db, "telegram_accounts");
    for (const column of ["flood_wait_until", "pacing_hold_until", "read_recovery_at", "read_interval_ms", "adaptive_interval_ms"]) {
      expect(accountColumns.has(column), column).toBe(true);
    }

    const jobColumns = tableColumns(db, "sync_jobs");
    for (const column of [
      "allowed_media_types", "keyword_whitelist", "keyword_blacklist", "regex_whitelist", "regex_blacklist",
      "selection", "search_query", "local_skips", "send_attempts", "forward_attempts", "forward_confirmed",
      "forward_unmapped", "flood_wait_events", "last_send_attempt_at", "retry_after", "consecutive_transient_errors",
      "run_started_at", "runtime_ms",
    ]) {
      expect(jobColumns.has(column), column).toBe(true);
    }

    const job = db.prepare(`SELECT * FROM sync_jobs WHERE id = 'job_legacy'`).get() as Record<string, unknown>;
    expect(job.selection).toBe("range");
    expect(job.allowed_media_types).toBe("[]");
    expect(job.local_skips).toBe(0);
    expect(job.consecutive_transient_errors).toBe(0);
    expect(job.runtime_ms).toBe(0);
    expect(typeof job.run_started_at).toBe("string");
    expect(job.last_error_code).toBeNull();
    expect(job.last_error_message).toBeNull();

    const record = db.prepare(`SELECT * FROM message_transfer_records WHERE id = 'rec_legacy'`).get() as Record<string, unknown>;
    expect(record.status).toBe("warn");

    const account = db.prepare(`SELECT adaptive_interval_ms FROM telegram_accounts WHERE id = 'acct_legacy'`).get() as { adaptive_interval_ms: number };
    expect(account.adaptive_interval_ms).toBe(ADAPTIVE_FLOOD_BACKOFF_MAX_MS);
  });

  it("creates the runtime trigger for migrated running jobs", () => {
    db.prepare(`UPDATE sync_jobs SET run_started_at = ? WHERE id = ?`).run("2026-01-01T00:00:00.000Z", "job_legacy");
    db.prepare(`UPDATE sync_jobs SET status = ?, updated_at = ? WHERE id = ?`).run(
      "paused", "2026-01-01T00:00:02.000Z", "job_legacy",
    );

    const job = db.prepare(`SELECT status, run_started_at, runtime_ms FROM sync_jobs WHERE id = ?`).get("job_legacy") as {
      status: string;
      run_started_at: string | null;
      runtime_ms: number;
    };
    expect(job).toEqual({
      status: "paused",
      run_started_at: null,
      runtime_ms: 2000,
    });
  });
});
