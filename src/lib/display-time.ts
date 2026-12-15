export const UTC8_OFFSET_MS = 8 * 60 * 60 * 1000;

export function formatLogTime(timestamp = Date.now()) {
  return new Date(timestamp + UTC8_OFFSET_MS).toISOString().replace("Z", "+08:00");
}

export function formatDateTime(value: string | null) {
  if (!value) return "—";
  const timestamp = Date.parse(value);
  if (Number.isNaN(timestamp)) return value;
  return `${formatLogTime(timestamp).slice(0, 19).replace("T", " ")} UTC+8`;
}
