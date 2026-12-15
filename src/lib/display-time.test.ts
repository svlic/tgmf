import { expect, it } from "vitest";
import { formatDateTime, formatLogTime } from "@/lib/display-time";

it("shows the same UTC+8 date across the year boundary on screen and in logs", () => {
  const utc = "2025-12-31T16:05:09.123Z";
  const logTime = formatLogTime(Date.parse(utc));
  expect(logTime).toBe("2026-01-01T00:05:09.123+08:00");
  expect(formatDateTime(utc)).toBe("2026-01-01 00:05:09 UTC+8");
  expect(formatDateTime(logTime)).toBe(formatDateTime(utc));
});
