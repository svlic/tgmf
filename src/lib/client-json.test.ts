import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchJson } from "@/lib/client-json";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchJson", () => {
  it("passes the request init through and returns ok and error envelopes unchanged", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, data: { id: "job_1" } }), {
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const init: RequestInit = { method: "POST", credentials: "same-origin", body: "{}" };
    await expect(fetchJson<{ id: string }>("/api/jobs", init)).resolves.toEqual({ ok: true, data: { id: "job_1" } });
    expect(fetchMock).toHaveBeenCalledWith("/api/jobs", init);

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, error: "Invalid payload" }), {
        headers: { "content-type": "application/json; charset=utf-8" },
      }),
    );
    await expect(fetchJson("/api/jobs")).resolves.toEqual({ ok: false, error: "Invalid payload" });
  });

  it("rejects non-JSON responses such as proxy error pages", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response("<html>Bad Gateway</html>", { status: 502, headers: { "content-type": "text/html" } }),
    ));

    await expect(fetchJson("/api/jobs")).rejects.toThrow("Unexpected response format (502)");
  });
});