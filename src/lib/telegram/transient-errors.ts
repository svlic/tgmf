import { JobExecutionError } from "@/lib/telegram/job-execution";
import { getTelegramFloodWaitInfo } from "@/lib/telegram/flood-wait";
import { safeErrorMessage } from "@/lib/utils";

/**
 * Maximum consecutive transient job-level failures before failing the job permanently.
 * Resets to 0 whenever the job makes forward progress (sends or skips a message/page).
 */
export const MAX_CONSECUTIVE_TRANSIENT_ERRORS = 5;

/** Exponential backoff schedule (seconds) for job-level transient retries: 10s -> 30s -> 90s -> 180s -> 300s. */
const TRANSIENT_RETRY_DELAYS_SECONDS = [10, 30, 90, 180, 300] as const;

/** Maximum in-process retries for lightweight idempotent read RPCs on transient network/5xx errors. */
export const READ_RPC_MAX_RETRIES = 2;
export const READ_RPC_RETRY_BASE_DELAY_MS = 1_500;

/**
 * Phases that never mutate target channel state and can always be retried safely after a timeout or disconnect.
 * Notably excludes "forward", "send_text", and "upload_media" where delivery may have succeeded remotely.
 */
const SAFE_TIMEOUT_RETRY_PHASES = new Set([
  "connect",
  "search",
  "fetch_messages",
  "fetch_album",
  "download_media",
  "rate_limit",
]);

const TRANSIENT_ERROR_CODE_SET = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ENOTFOUND",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const PERMANENT_TELEGRAM_ERROR_PATTERN =
  /\b(AUTH_KEY_|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|PHONE_NUMBER_BANNED|CHANNEL_PRIVATE|CHANNEL_INVALID|CHAT_ADMIN_REQUIRED|CHAT_WRITE_FORBIDDEN|USER_BANNED_IN_CHANNEL|PEER_ID_INVALID|MSG_ID_INVALID|MESSAGE_ID_INVALID|INPUT_USER_DEACTIVATED|API_ID_INVALID|FLOOD_WAIT_|SLOWMODE_WAIT_)/i;

const TRANSIENT_MESSAGE_PATTERN =
  /\b(TIMEOUT|TIMED OUT|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|SOCKET|NOT CONNECTED|DISCONNECTED|CONNECTION CLOSED|CONNECTION LOST|NETWORK|INTERNAL|RPC_CALL_FAIL|RPC_MCGET_FAIL|WORKER_BUSY_TOO_LONG_RETRY|MSG_WAIT_FAILED|PERSISTENT_TIMESTAMP_OUTDATED|INTERDC_\d+_CALL_ERROR|INTERDC_\d+_CALL_RICH_ERROR|SERVICE_UNAVAILABLE|BAD_GATEWAY|GATEWAY_TIMEOUT)\b/i;

function readErrorNumber(error: object, field: string): number | null {
  if (!(field in error)) {
    return null;
  }
  const value = (error as Record<string, unknown>)[field];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readErrorString(error: object, field: string): string {
  if (!(field in error)) {
    return "";
  }
  const value = (error as Record<string, unknown>)[field];
  return typeof value === "string" ? value : "";
}

/**
 * Determine whether an operation timeout occurred in a read-only / setup phase that is safe to retry automatically.
 * Send/forward/upload timeouts are NOT safe to retry automatically because Telegram may have delivered the message.
 */
export function isRetryableTimeoutError(error: unknown): boolean {
  return error instanceof JobExecutionError
    && error.code === "operation_timeout"
    && SAFE_TIMEOUT_RETRY_PHASES.has(error.phase);
}

/**
 * Determine whether an error is a transient network, socket, or Telegram 5xx server failure
 * that warrants a retry/reconnect instead of failing a message or terminating a long job.
 */
export function isTransientTelegramError(error: unknown): boolean {
  if (error === null || error === undefined) {
    return false;
  }
  if (getTelegramFloodWaitInfo(error) !== null) {
    return false;
  }
  if (error instanceof JobExecutionError) {
    return isRetryableTimeoutError(error);
  }

  const message = safeErrorMessage(error);
  if (typeof error === "object") {
    const errorMessageField = readErrorString(error, "errorMessage");
    const combinedText = `${errorMessageField} ${message}`;

    if (PERMANENT_TELEGRAM_ERROR_PATTERN.test(combinedText)) {
      return false;
    }

    const numericCode = readErrorNumber(error, "code") ?? readErrorNumber(error, "errorCode");
    if (numericCode !== null && (numericCode === 500 || numericCode === 502 || numericCode === 503 || numericCode === 504 || numericCode === -500 || numericCode === -503)) {
      return true;
    }

    const stringCode = readErrorString(error, "code").toUpperCase();
    if (TRANSIENT_ERROR_CODE_SET.has(stringCode)) {
      return true;
    }

    if (TRANSIENT_MESSAGE_PATTERN.test(combinedText)) {
      return true;
    }
    return false;
  }

  if (typeof error === "string") {
    return !PERMANENT_TELEGRAM_ERROR_PATTERN.test(error) && TRANSIENT_MESSAGE_PATTERN.test(error);
  }

  return false;
}

/**
 * Compute exponential retry delay in milliseconds for consecutive transient job failures.
 * consecutiveErrors is 1-based (1 for the first transient error).
 */
export function computeTransientRetryDelayMs(consecutiveErrors: number): number {
  const index = Math.min(
    Math.max(0, Math.floor(consecutiveErrors) - 1),
    TRANSIENT_RETRY_DELAYS_SECONDS.length - 1,
  );
  return TRANSIENT_RETRY_DELAYS_SECONDS[index] * 1_000;
}
