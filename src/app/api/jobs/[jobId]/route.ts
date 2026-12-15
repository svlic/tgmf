import { unstable_rethrow as rethrowNextError } from "next/navigation";
import { assertCsrf } from "@/lib/csrf";
import { accountRepository, jobRepository } from "@/lib/db/repositories";
import { fail, ok } from "@/lib/http";
import { jobSchema } from "@/lib/validation/forms";

export async function PUT(request: Request, context: { params: Promise<{ jobId: string }> }) {
  try {
    await assertCsrf();
    const { jobId } = await context.params;
    const body = await request.json();
    const job = jobRepository.getById(jobId);
    if (!job) return fail("Job not found", 404);
    if (job.status !== "paused") return fail("Only paused jobs can be edited", 409);
    const payload = jobSchema.safeParse(body);
    if (!payload.success) return fail(payload.error.issues[0].message, 400);
    if (payload.data.accountId !== job.account_id && accountRepository.getById(payload.data.accountId)?.login_state !== "ready") {
      return fail("Select a ready account", 400);
    }
    const updated = body.updatedAt === job.updated_at && jobRepository.updatePaused(job, payload.data);
    if (!updated) return fail("This job changed. Reload the page before editing again.", 409);
    return ok({ job: updated });
  } catch (error) {
    rethrowNextError(error);
    return fail(error instanceof Error ? error.message : "Failed to update job", 400);
  }
}
