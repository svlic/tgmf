const TELEGRAM_FLOOD_WAIT_ERROR_CODE = 420;
const FLOOD_WAIT_SECONDS_PATTERN =
  /(?:FLOOD_WAIT_|FLOOD_PREMIUM_WAIT_|FLOOD_TEST_PHONE_WAIT_|SLOWMODE_WAIT_|A wait of )(\d+)/;

export const FLOOD_WAIT_COOLDOWN_BUFFER_SECONDS = 2;
export const ADAPTIVE_BACKOFF_MIN_BASE_MS = 1_000;
export const ADAPTIVE_BACKOFF_MAX_MS = 300_000;
export const ADAPTIVE_READ_BACKOFF_MAX_MS = 15_000;
export const ADAPTIVE_RECOVERY_MIN_STEP_MS = 500;
export const ADAPTIVE_RECOVERY_SUCCESS_STREAK = 3;

export type FloodWaitKind = "flood_wait" | "slow_mode";

export type FloodWaitInfo = {
  seconds: number;
  kind: FloodWaitKind;
};

function readNumericField(error: object, field: string): number | null {
  if (!(field in error)) {
    return null;
  }
  const value = (error as Record<string, unknown>)[field];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readStringField(error: object, field: string): string {
  if (!(field in error)) {
    return "";
  }
  const value = (error as Record<string, unknown>)[field];
  return typeof value === "string" ? value : "";
}

function isFloodClassName(name: string): boolean {
  return name === "FloodWaitError"
    || name === "FloodTestPhoneWaitError"
    || name === "SlowModeWaitError"
    || name === "FloodError";
}

/**
 * Extract structured wait duration and kind from GramJS FloodWaitError / SlowModeWaitError
 * as well as serialized RPC error messages.
 */
export function getTelegramFloodWaitInfo(error: unknown): FloodWaitInfo | null {
  if (typeof error !== "object" || error === null) {
    return null;
  }

  const code = readNumericField(error, "code") ?? readNumericField(error, "errorCode");
  const errorName = readStringField(error, "name") || error.constructor?.name || "";
  const errorMessageField = readStringField(error, "errorMessage");
  const message = error instanceof Error ? error.message : readStringField(error, "message");
  const combinedText = `${errorMessageField} ${message}`;

  const isSlowMode = errorName === "SlowModeWaitError"
    || combinedText.includes("SLOWMODE_WAIT_")
    || combinedText.includes("before sending another message in this chat");
  const isFloodError = code === TELEGRAM_FLOOD_WAIT_ERROR_CODE
    || isFloodClassName(errorName)
    || /FLOOD_(?:PREMIUM_|TEST_PHONE_)?WAIT_|SLOWMODE_WAIT_/.test(combinedText)
    || /A wait of \d+ seconds is required/.test(combinedText);

  if (!isFloodError) {
    return null;
  }

  const secondsField = readNumericField(error, "seconds");
  if (secondsField !== null && secondsField > 0) {
    return {
      seconds: Math.ceil(secondsField),
      kind: isSlowMode ? "slow_mode" : "flood_wait",
    };
  }

  const matchedSeconds = FLOOD_WAIT_SECONDS_PATTERN.exec(combinedText)?.[1];
  if (!matchedSeconds) {
    return null;
  }

  const waitSeconds = Number.parseInt(matchedSeconds, 10);
  if (!Number.isSafeInteger(waitSeconds) || waitSeconds <= 0) {
    return null;
  }

  return {
    seconds: waitSeconds,
    kind: isSlowMode ? "slow_mode" : "flood_wait",
  };
}

export function getTelegramFloodWaitSeconds(error: unknown): number | null {
  return getTelegramFloodWaitInfo(error)?.seconds ?? null;
}

/**
 * Compute cooldown duration in milliseconds with a small buffer so the next request
 * does not land on the exact server-side expiry boundary.
 */
export function computeFloodWaitCooldownMs(waitSeconds: number): number {
  const normalizedSeconds = Math.max(1, Math.ceil(waitSeconds));
  return (normalizedSeconds + FLOOD_WAIT_COOLDOWN_BUFFER_SECONDS) * 1_000;
}

/**
 * Compute the next adaptive send interval after a FloodWait/SlowModeWait.
 * - Uses a non-zero base even when delay_seconds=0 so backoff always activates.
 * - Scales smoothly with waitSeconds so a severe wait (e.g. 120s) steps up meaningfully
 *   instead of staying stuck at a tiny interval, while capping at ADAPTIVE_BACKOFF_MAX_MS.
 */
export function computeNextAdaptiveIntervalMs(input: {
  currentAdaptiveMs: number;
  configuredIntervalMs: number;
  waitSeconds: number;
  kind?: FloodWaitKind;
}): number {
  const current = Math.max(0, input.currentAdaptiveMs);
  const configured = Math.max(0, input.configuredIntervalMs);
  const waitMs = Math.max(0, Math.ceil(input.waitSeconds) * 1_000);

  if (input.kind === "slow_mode") {
    // SlowModeWait directly reports the target chat's slow-mode window; keep pacing at least waitSeconds.
    const slowModeTarget = Math.max(current, configured, waitMs);
    return Math.min(slowModeTarget, ADAPTIVE_BACKOFF_MAX_MS);
  }

  const baseMs = Math.max(current, configured, ADAPTIVE_BACKOFF_MIN_BASE_MS);
  const doubledMs = baseMs * 2;
  // Factor in severe waits gently (e.g., 60s wait -> >= 6s pacing; 300s wait -> >= 30s pacing).
  const waitInformedFloorMs = Math.round(waitMs * 0.1);
  return Math.min(Math.max(doubledMs, waitInformedFloorMs), ADAPTIVE_BACKOFF_MAX_MS);
}

/**
 * Compute the recovered adaptive interval after a streak of successful sends.
 * Decays exponentially + linearly toward 0 (clearing the adaptive penalty once recovered),
 * and still works when configuredIntervalMs === 0.
 */
export function computeRecoveredAdaptiveIntervalMs(input: {
  currentAdaptiveMs: number;
  configuredIntervalMs: number;
}): number {
  const current = Math.max(0, input.currentAdaptiveMs);
  if (current === 0) {
    return 0;
  }

  const configured = Math.max(0, input.configuredIntervalMs);
  const stepMs = Math.max(
    ADAPTIVE_RECOVERY_MIN_STEP_MS,
    Math.round(current * 0.25),
    Math.round(configured * 0.5),
  );
  const next = Math.max(0, current - stepMs);
  // Once adaptive pacing is no stricter than the configured delay, clear it so delay=0 or lower-delay jobs aren't pinned.
  return next <= configured ? 0 : next;
}
