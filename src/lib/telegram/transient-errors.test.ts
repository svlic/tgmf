import { describe, expect, it } from "vitest";
import { FloodWaitError, SlowModeWaitError } from "telegram/errors";
import { JobExecutionError } from "@/lib/telegram/job-execution";
import {
  computeTransientRetryDelayMs,
  isRetryableTimeoutError,
  isTransientTelegramError,
} from "@/lib/telegram/transient-errors";

describe("transient error classification", () => {
  it("treats read/connect timeouts as retryable and send/forward/upload timeouts as non-retryable", () => {
    for (const phase of ["connect", "search", "fetch_messages", "fetch_album", "download_media", "rate_limit"]) {
      const error = new JobExecutionError("operation_timeout", phase);
      expect(isRetryableTimeoutError(error)).toBe(true);
      expect(isTransientTelegramError(error)).toBe(true);
    }

    for (const phase of ["forward", "send_text", "upload_media"]) {
      const error = new JobExecutionError("operation_timeout", phase);
      expect(isRetryableTimeoutError(error)).toBe(false);
      expect(isTransientTelegramError(error)).toBe(false);
    }

    expect(isTransientTelegramError(new JobExecutionError("control_changed", "control_check"))).toBe(false);
  });

  it("classifies network resets, timeouts, and Telegram 5xx errors as transient", () => {
    expect(isTransientTelegramError(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }))).toBe(true);
    expect(isTransientTelegramError(Object.assign(new Error("INTERNAL"), { code: 500 }))).toBe(true);
    expect(isTransientTelegramError(new Error("RPC_CALL_FAIL"))).toBe(true);
    expect(isTransientTelegramError(new Error("TIMEOUT"))).toBe(true);
    expect(isTransientTelegramError(new Error("Client is not connected"))).toBe(true);
  });

  it("never classifies FloodWait, auth/permission, or permanent Telegram errors as transient", () => {
    expect(isTransientTelegramError(new FloodWaitError({ capture: 60 }))).toBe(false);
    expect(isTransientTelegramError(new SlowModeWaitError({ capture: 30 }))).toBe(false);
    expect(isTransientTelegramError(new Error("AUTH_KEY_UNREGISTERED"))).toBe(false);
    expect(isTransientTelegramError(new Error("CHANNEL_PRIVATE"))).toBe(false);
    expect(isTransientTelegramError(new Error("CHAT_WRITE_FORBIDDEN"))).toBe(false);
    expect(isTransientTelegramError(new Error("Message is protected by Telegram no-forward restrictions"))).toBe(false);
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
