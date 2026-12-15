export function* errorChain(error: unknown) {
  const seen = new Set<object>();
  while (typeof error === "object" && error !== null && !seen.has(error)) {
    seen.add(error);
    yield error;
    error = "cause" in error ? error.cause : undefined;
  }
  if (typeof error === "string") yield { message: error };
}

export function readErrorNumber(error: object, field: string): number | null {
  if (!(field in error)) {
    return null;
  }
  const value = (error as Record<string, unknown>)[field];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function readErrorString(error: object, field: string): string {
  if (!(field in error)) {
    return "";
  }
  const value = (error as Record<string, unknown>)[field];
  return typeof value === "string" ? value : "";
}
