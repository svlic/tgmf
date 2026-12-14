import { describe, expect, it } from "vitest";
import { FloodWaitError, SlowModeWaitError } from "telegram/errors";
import { JobExecutionError } from "@/lib/telegram/job-execution";
import {
  computeTransientRetryDelayMs,
  isFatalJobError,
  isRetryableTimeoutError,
  isTransientTelegramError,
  isUncertainSendTimeoutError,
  shouldAutoContinueJobError,
} from "@/lib/telegram/transient-errors";

describe("transient error classification", () => {
  it("distinguishes read/connect timeouts from uncertain send timeouts, while auto-continuing both", () => {
    for (const phase of ["connect", "search", "fetch_messages", "fetch_album", "download_media", "rate_limit"]) {
      const error = new JobExecutionError("operation_timeout", phase);
      expect(isRetryableTimeoutError(error)).toBe(true);
      expect(isUncertainSendTimeoutError(error)).toBe(false);
      expect(isTransientTelegramError(error)).toBe(true);
      expect(shouldAutoContinueJobError(error)).toBe(true);
    }

    for (const phase of ["forward", "send_text", "upload_media"]) {
      const error = new JobExecutionError("operation_timeout", phase);
      expect(isRetryableTimeoutError(error)).toBe(false);
      expect(isUncertainSendTimeoutError(error)).toBe(true);
      expect(isTransientTelegramError(error)).toBe(false);
      expect(shouldAutoContinueJobError(error)).toBe(true);
    }

    const controlErr = new JobExecutionError("control_changed", "control_check");
    expect(isTransientTelegramError(controlErr)).toBe(false);
    expect(shouldAutoContinueJobError(controlErr)).toBe(false);
  });

  it("classifies network resets, timeouts, and Telegram 5xx errors as transient", () => {
    expect(isTransientTelegramError(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }))).toBe(true);
    expect(isTransientTelegramError(Object.assign(new Error("INTERNAL"), { code: 500 }))).toBe(true);
    expect(isTransientTelegramError(new Error("RPC_CALL_FAIL"))).toBe(true);
    expect(isTransientTelegramError(new Error("TIMEOUT"))).toBe(true);
    expect(isTransientTelegramError(new Error("Client is not connected"))).toBe(true);
    expect(isTransientTelegramError(new Error("Request was unsuccessful 5 time(s)"))).toBe(true);
  });

  it("marks auth/session/permission errors as fatal and stops auto-continue", () => {
    for (const msg of ["AUTH_KEY_UNREGISTERED", "SESSION_REVOKED", "CHANNEL_PRIVATE", "CHAT_WRITE_FORBIDDEN", "Account not found"]) {
      const err = new Error(msg);
      expect(isFatalJobError(err)).toBe(true);
      expect(shouldAutoContinueJobError(err)).toBe(false);
      expect(isTransientTelegramError(err)).toBe(false);
    }

    expect(shouldAutoContinueJobError(new FloodWaitError({ capture: 60 }))).toBe(false);
    expect(shouldAutoContinueJobError(new SlowModeWaitError({ capture: 30 }))).toBe(false);
    expect(isTransientTelegramError(new Error("Message is protected by Telegram no-forward restrictions"))).toBe(false);
    // Unexpected non-fatal runtime errors at job level auto-continue up to the consecutive retry cap.
    expect(shouldAutoContinueJobError(new Error("Unexpected MTProto state error"))).toBe(true);
  });

  it("computes bounded exponential retry delays", () => {
    expect(computeTransientRetryDelayMs(1)).toBe(10_000);
    expect(computeTransientRetryDelayMs(2)).toBe(30_000);
    expect(computeTransientRetryDelayMs(3)).toBe(90_000);
    expect(computeTransientRetryDelayMs(4)).toBe(180_000);
    expect(computeTransientRetryDelayMs(5)).toBe(300_000);
    expect(computeTransientRetryDelayMs(99)).toBe(300_000);
  });
});
