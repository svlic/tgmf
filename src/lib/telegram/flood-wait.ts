const TELEGRAM_FLOOD_WAIT_ERROR_CODE = 420;
const FLOOD_WAIT_SECONDS_PATTERN =
  /(?:FLOOD_WAIT_|FLOOD_PREMIUM_WAIT_|FLOOD_TEST_PHONE_WAIT_|SLOWMODE_WAIT_|A wait of )(\d+)/;

export const FLOOD_WAIT_COOLDOWN_BUFFER_SECONDS = 2;
export const LONG_FLOOD_WAIT_SECONDS = 600;
export const LONG_FLOOD_PACING_HOLD_MS = 30 * 60_000;
export const ADAPTIVE_BACKOFF_MIN_BASE_MS = 1_500;
export const ADAPTIVE_FLOOD_BACKOFF_MAX_MS = 30_000;
export const ADAPTIVE_SLOW_MODE_MAX_MS = 300_000;
export const ADAPTIVE_READ_BACKOFF_MAX_MS = 5_000;
export const ADAPTIVE_RECOVERY_MIN_STEP_MS = 500;
export const ADAPTIVE_RECOVERY_MAX_STEP_MS = 3_000;
export const ADAPTIVE_RECOVERY_DECAY_RATIO = 0.2;
export const ADAPTIVE_RECOVERY_SUCCESS_STREAK = 10;
export const ADAPTIVE_RECOVERY_MIN_SENDS = 3;
export const ADAPTIVE_RECOVERY_WINDOW_MS = 60_000;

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

function getFloodWaitSeverityFloorMs(waitSeconds: number): number {
  if (waitSeconds >= LONG_FLOOD_WAIT_SECONDS) {
    return 10_000;
  }
  if (waitSeconds >= 120) {
    return 6_000;
  }
  if (waitSeconds >= 30) {
    return 4_000;
  }
  return 0;
}

/**
 * Compute the next adaptive send interval after a FloodWait/SlowModeWait.
 * - Uses a bounded step (2x on first hit, 1.5x on repeat hits) and a modest wait-tier floor
 *   so long server-side cooldowns (e.g. 2911s) never inflate per-message pacing to minutes.
 * - Caps normal flood_wait backoff at 30s (unless configured delay is higher) while allowing
 *   slow_mode to match the chat's slow-mode window up to 300s.
 */
export function computeNextAdaptiveIntervalMs(input: {
  currentAdaptiveMs: number;
  configuredIntervalMs: number;
  waitSeconds: number;
  kind?: FloodWaitKind;
}): number {
  const current = Math.max(0, input.currentAdaptiveMs);
  const configured = Math.max(0, input.configuredIntervalMs);
  const waitSeconds = Math.max(0, Math.ceil(input.waitSeconds));

  if (input.kind === "slow_mode") {
    const slowModeTarget = Math.max(current, configured, waitSeconds * 1_000);
    return Math.min(slowModeTarget, ADAPTIVE_SLOW_MODE_MAX_MS);
  }

  const maxFloodAdaptiveMs = Math.min(
    Math.max(ADAPTIVE_FLOOD_BACKOFF_MAX_MS, configured * 2),
    ADAPTIVE_SLOW_MODE_MAX_MS,
  );
  const baseMs = Math.max(current, configured, ADAPTIVE_BACKOFF_MIN_BASE_MS);
  const steppedMs = current > 0
    ? Math.max(Math.round(baseMs * 1.5), baseMs + 1_000)
    : Math.max(Math.round(baseMs * 2), configured + 2_000);
  const severityFloorMs = getFloodWaitSeverityFloorMs(waitSeconds);
  return Math.min(Math.max(steppedMs, severityFloorMs), maxFloodAdaptiveMs);
}

/**
 * Decide whether an account has sustained enough clean sends to step down adaptive pacing.
 * Requires either 10 consecutive sends (preventing rapid sawtooth re-flooding at fast rates)
 * or at least 3 sends spanning 60s (so slow backed-off rates still recover smoothly).
 */
export function shouldTriggerAdaptiveRecovery(input: {
  successfulSendStreak: number;
  cleanWindowElapsedMs: number;
}): boolean {
  if (input.successfulSendStreak >= ADAPTIVE_RECOVERY_SUCCESS_STREAK) {
    return true;
  }
  return input.successfulSendStreak >= ADAPTIVE_RECOVERY_MIN_SENDS
    && input.cleanWindowElapsedMs >= ADAPTIVE_RECOVERY_WINDOW_MS;
}

/**
 * Compute the recovered adaptive interval after a clean sending window.
 * Decays gradually (20% bounded to [500ms, 3000ms]) and clears to 0 once at or below configured delay.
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
  const stepMs = Math.min(
    ADAPTIVE_RECOVERY_MAX_STEP_MS,
    Math.max(ADAPTIVE_RECOVERY_MIN_STEP_MS, Math.round(current * ADAPTIVE_RECOVERY_DECAY_RATIO)),
  );
  const next = Math.max(0, current - stepMs);
  return next <= configured ? 0 : next;
}
