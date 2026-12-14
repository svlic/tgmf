import { beforeEach, describe, expect, it, vi } from "vitest";

const { assertCsrfMock } = vi.hoisted(() => ({
  assertCsrfMock: vi.fn(async () => undefined),
}));

vi.mock("@/lib/csrf", () => ({
  assertCsrf: assertCsrfMock,
}));

vi.mock("next/navigation", () => ({
  unstable_rethrow: vi.fn(),
}));

async function loadModules() {
  vi.resetModules();
  process.env.DATABASE_URL = ":memory:";
  process.env.APP_ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef";

  const repositories = await import("@/lib/db/repositories");
  const startRoute = await import("@/app/api/jobs/[jobId]/start/route");
  const pauseRoute = await import("@/app/api/jobs/[jobId]/pause/route");
  const resumeRoute = await import("@/app/api/jobs/[jobId]/resume/route");
  const cancelRoute = await import("@/app/api/jobs/[jobId]/cancel/route");

  return { repositories, startRoute, pauseRoute, resumeRoute, cancelRoute };
}

function createDraftJob(repositories: Awaited<ReturnType<typeof loadModules>>["repositories"]) {
  const account = repositories.accountRepository.create({
    label: "Route Test",
    phoneNumber: "+15550009999",
  });
  const job = repositories.jobRepository.create({
    accountId: account!.id,
    sourceChannelRef: "@source",
    targetChannelRef: "@target",
    startMessageId: 1,
    endMessageId: 5,
    jobOrder: "asc",
    mode: "forward",
    albumStrategy: "full_group",
  });
  return job!;
}

async function callRoute(
  handler: (request: Request, context: { params: Promise<{ jobId: string }> }) => Promise<Response>,
  jobId: string,
) {
  const response = await handler(new Request("http://localhost/api/jobs", { method: "POST" }), {
    params: Promise.resolve({ jobId }),
  });
  return { status: response.status, body: await response.json() };
}

describe("job control API routes", () => {
  beforeEach(() => {
    assertCsrfMock.mockReset();
    assertCsrfMock.mockResolvedValue(undefined);
  });

  it("returns 404 for missing jobs across start, pause, resume, and cancel", async () => {
    const { startRoute, pauseRoute, resumeRoute, cancelRoute } = await loadModules();

    for (const route of [startRoute, pauseRoute, resumeRoute, cancelRoute]) {
      const result = await callRoute(route.POST, "job_missing");
      expect(result.status).toBe(404);
      expect(result.body).toEqual({ ok: false, error: "Job not found" });
    }
  });

  it("enforces allowed status transitions and returns 409 with exact messages on invalid states", async () => {
    const { repositories, startRoute, pauseRoute, resumeRoute, cancelRoute } = await loadModules();
    const job = createDraftJob(repositories);

    expect(await callRoute(pauseRoute.POST, job.id)).toEqual({
      status: 409,
      body: { ok: false, error: "Only pending or running jobs can be paused" },
    });
    expect(await callRoute(resumeRoute.POST, job.id)).toEqual({
      status: 409,
      body: { ok: false, error: "Only paused or failed jobs can be resumed" },
    });

    const started = await callRoute(startRoute.POST, job.id);
    expect(started.status).toBe(200);
    expect(started.body.ok).toBe(true);
    expect(started.body.data.job.status).toBe("pending");

    expect(await callRoute(startRoute.POST, job.id)).toEqual({
      status: 409,
      body: { ok: false, error: "Only draft jobs can be started" },
    });

    const paused = await callRoute(pauseRoute.POST, job.id);
    expect(paused.status).toBe(200);
    expect(paused.body.data.job.status).toBe("paused");

    const resumed = await callRoute(resumeRoute.POST, job.id);
    expect(resumed.status).toBe(200);
    expect(resumed.body.data.job.status).toBe("pending");

    repositories.jobRepository.setStatus(job.id, "failed", {
      last_error_code: "worker_job_failed",
      last_error_message: "operation_timeout: fetch_album",
      finished_at: "2026-12-14T00:00:00.000Z",
    });
    const resumedFailed = await callRoute(resumeRoute.POST, job.id);
    expect(resumedFailed.status).toBe(200);
    expect(resumedFailed.body.data.job).toMatchObject({
      status: "pending",
      finished_at: null,
      last_error_code: null,
      last_error_message: null,
      consecutive_transient_errors: 0,
    });

    const cancelled = await callRoute(cancelRoute.POST, job.id);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.job.status).toBe("cancelled");

    expect(await callRoute(resumeRoute.POST, job.id)).toEqual({
      status: 409,
      body: { ok: false, error: "Only paused or failed jobs can be resumed" },
    });

    expect(await callRoute(cancelRoute.POST, job.id)).toEqual({
      status: 409,
      body: { ok: false, error: "Completed or cancelled jobs cannot be cancelled again" },
    });
  });

  it("returns 400 when CSRF verification fails", async () => {
    const { startRoute } = await loadModules();
    assertCsrfMock.mockRejectedValueOnce(new Error("Invalid CSRF token"));

    const result = await callRoute(startRoute.POST, "job_any");
    expect(result).toEqual({
      status: 400,
      body: { ok: false, error: "Invalid CSRF token" },
    });
  });
});
