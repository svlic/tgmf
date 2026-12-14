import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const ENCRYPTION_KEY_ERROR =
  "APP_ENCRYPTION_KEY must be at least 32 characters and should be a server-side random secret, not a login password.";

export type BaseEnv = {
  DATABASE_URL: string;
  TELEGRAM_API_ID: string;
  TELEGRAM_API_HASH: string;
};

function parseBaseEnv(raw: {
  DATABASE_URL: string | undefined;
  TELEGRAM_API_ID: string | undefined;
  TELEGRAM_API_HASH: string | undefined;
}): BaseEnv {
  const databaseUrl = raw.DATABASE_URL === undefined ? "data/app.db" : raw.DATABASE_URL;
  if (databaseUrl.length < 1) {
    throw new Error("DATABASE_URL must be a non-empty string.");
  }

  return {
    DATABASE_URL: databaseUrl,
    TELEGRAM_API_ID: raw.TELEGRAM_API_ID ?? "",
    TELEGRAM_API_HASH: raw.TELEGRAM_API_HASH ?? "",
  };
}

function parseAppEncryptionKey(value: string): string {
  if (value.length < 32) {
    throw new Error(ENCRYPTION_KEY_ERROR);
  }

  return value;
}

let cachedBaseEnv: BaseEnv | null = null;
let cachedAppEncryptionKey: string | null = null;

export function getBaseEnv(): BaseEnv {
  if (!cachedBaseEnv) {
    cachedBaseEnv = parseBaseEnv({
      DATABASE_URL: process.env.DATABASE_URL,
      TELEGRAM_API_ID: process.env.TELEGRAM_API_ID,
      TELEGRAM_API_HASH: process.env.TELEGRAM_API_HASH,
    });
  }

  return cachedBaseEnv;
}

export function getAppEncryptionKey(): string {
  if (!cachedAppEncryptionKey) {
    const configuredKey = process.env.APP_ENCRYPTION_KEY;
    if (configuredKey) {
      cachedAppEncryptionKey = parseAppEncryptionKey(configuredKey);
      return cachedAppEncryptionKey;
    }

    const { DATABASE_URL } = getBaseEnv();
    const directory = DATABASE_URL === ":memory:" ? resolve("data") : dirname(resolve(DATABASE_URL));
    const keyPath = join(directory, "app-encryption.key");

    try {
      cachedAppEncryptionKey = parseAppEncryptionKey(readFileSync(keyPath, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }

      mkdirSync(directory, { recursive: true });
      const temporaryPath = `${keyPath}.${randomBytes(16).toString("hex")}.tmp`;
      writeFileSync(temporaryPath, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
      try {
        try {
          // Publish a complete file without replacing a concurrent web/worker winner.
          linkSync(temporaryPath, keyPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
            throw error;
          }
        }
      } finally {
        unlinkSync(temporaryPath);
      }

      cachedAppEncryptionKey = parseAppEncryptionKey(readFileSync(keyPath, "utf8"));
    }
  }

  return cachedAppEncryptionKey;
}
