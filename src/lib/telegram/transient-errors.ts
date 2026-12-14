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
 * Phases that never mutate target channel state and can be retried on the same message.
 */
const SAFE_TIMEOUT_RETRY_PHASES = new Set([
  "connect",
  "search",
  "fetch_messages",
  "fetch_album",
  "download_media",
  "rate_limit",
]);

/**
 * Send-like phases where an operation timeout means remote delivery is uncertain.
 * The affected message(s) are already isolated as terminal `warn` records so they will NOT be resent,
 * and the job itself can safely defer and auto-continue with subsequent messages after Worker restart.
 */
const UNCERTAIN_SEND_TIMEOUT_PHASES = new Set([
  "forward",
  "send_text",
  "upload_media",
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

/**
 * Fatal account/configuration/permission errors that cannot recover on their own and require user action.
 */
const FATAL_JOB_ERROR_PATTERN =
  /\b(AUTH_KEY_|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|PHONE_NUMBER_BANNED|CHANNEL_PRIVATE|CHANNEL_INVALID|CHAT_ADMIN_REQUIRED|CHAT_WRITE_FORBIDDEN|USER_BANNED_IN_CHANNEL|PEER_ID_INVALID|INPUT_USER_DEACTIVATED|API_ID_INVALID|API_HASH_INVALID|ACCOUNT NOT FOUND|JOB NO LONGER EXISTS|SEARCH_QUERY IS REQUIRED)/i;

const PERMANENT_MESSAGE_ERROR_PATTERN =
  /\b(AUTH_KEY_|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|PHONE_NUMBER_BANNED|CHANNEL_PRIVATE|CHANNEL_INVALID|CHAT_ADMIN_REQUIRED|CHAT_WRITE_FORBIDDEN|USER_BANNED_IN_CHANNEL|PEER_ID_INVALID|MSG_ID_INVALID|MESSAGE_ID_INVALID|INPUT_USER_DEACTIVATED|API_ID_INVALID|FLOOD_WAIT_|SLOWMODE_WAIT_|PROTECTED BY TELEGRAM NO-FORWARD|CHAT_FORWARDS_RESTRICTED|MESSAGE_ID_INVALID|MEDIA_EMPTY)/i;

const TRANSIENT_MESSAGE_PATTERN =
  /\b(TIMEOUT|TIMED OUT|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|SOCKET|NOT CONNECTED|DISCONNECTED|CONNECTION CLOSED|CONNECTION LOST|NETWORK|INTERNAL|RPC_CALL_FAIL|RPC_MCGET_FAIL|WORKER_BUSY_TOO_LONG_RETRY|MSG_WAIT_FAILED|PERSISTENT_TIMESTAMP_OUTDATED|INTERDC_\d+_CALL_ERROR|INTERDC_\d+_CALL_RICH_ERROR|SERVICE_UNAVAILABLE|BAD_GATEWAY|GATEWAY_TIMEOUT|REQUEST WAS UNSUCCESSFUL|CONNECTION_NOT_INITED)\b/i;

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

function getCombinedErrorText(error: unknown): string {
  if (typeof error === "string") {
    return error;
  }
  const message = safeErrorMessage(error);
  if (typeof error === "object" && error !== null) {
    const errorMessageField = readErrorString(error, "errorMessage");
    return `${errorMessageField} ${message}`.trim();
  }
  return message;
}

/**
 * Determine whether an operation timeout occurred in a read-only / setup phase that is safe to retry on the same message.
 */
export function isRetryableTimeoutError(error: unknown): boolean {
  return error instanceof JobExecutionError
    && error.code === "operation_timeout"
    && SAFE_TIMEOUT_RETRY_PHASES.has(error.phase);
}

/**
 * Determine whether an operation timeout occurred during a send/forward/upload phase.
 * The timed-out message(s) are marked terminal `warn` and will not be resent, while the job continues.
 */
export function isUncertainSendTimeoutError(error: unknown): boolean {
  return error instanceof JobExecutionError
    && error.code === "operation_timeout"
    && UNCERTAIN_SEND_TIMEOUT_PHASES.has(error.phase);
}

/**
 * Determine whether an error is a fatal job-level error (auth/session revoked, missing permissions, invalid config)
 * that should immediately stop the job for manual intervention instead of auto-continuing.
 */
export function isFatalJobError(error: unknown): boolean {
  if (error === null || error === undefined) {
    return false;
  }
  if (error instanceof JobExecutionError) {
    return false;
  }
  return FATAL_JOB_ERROR_PATTERN.test(getCombinedErrorText(error));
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

  const combinedText = getCombinedErrorText(error);
  if (PERMANENT_MESSAGE_ERROR_PATTERN.test(combinedText)) {
    return false;
  }

  if (typeof error === "object") {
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
    return TRANSIENT_MESSAGE_PATTERN.test(error);
  }

  return false;
}

/**
 * Determine whether a job-level exception should auto-defer with exponential backoff
 * instead of immediately failing the entire long-running job for manual intervention.
 * Covers read/connect timeouts, uncertain send timeouts (after isolating timed-out items as warn),
 * transient network/5xx errors, and unexpected non-fatal runtime glitches up to the consecutive retry cap.
 */
export function shouldAutoContinueJobError(error: unknown): boolean {
  if (error instanceof JobExecutionError && error.code === "control_changed") {
    return false;
  }
  if (getTelegramFloodWaitInfo(error) !== null) {
    return false;
  }
  if (isFatalJobError(error)) {
    return false;
  }
  return true;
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
