export type JsonEnvelope<T> = { ok: true; data: T } | { ok: false; error: string };

/** Fetch an API route and parse its JSON envelope, rejecting non-JSON responses (e.g. proxy error pages). */
export async function fetchJson<T>(url: string, init?: RequestInit): Promise<JsonEnvelope<T>> {
  const response = await fetch(url, init);
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) {
    throw new Error(`Unexpected response format (${response.status})`);
  }
  return (await response.json()) as JsonEnvelope<T>;
}