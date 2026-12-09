import { assertCsrf } from "@/lib/csrf";
import { jobRepository } from "@/lib/db/repositories";
import { fail, ok } from "@/lib/http";
import type { JobStatus, SyncJobRow } from "@/lib/types";
import { unstable_rethrow as rethrowNextError } from "next/navigation";

type JobControlConfig = {
  canTransition: (status: JobStatus) => boolean;
  conflictMessage: string;
  transition: (jobId: string) => SyncJobRow | null;
  fallbackError: string;
};

export async function handleJobControlPost(
  context: { params: Promise<{ jobId: string }> },
  config: JobControlConfig,
) {
  try {
    await assertCsrf();
    const { jobId } = await context.params;
    const job = jobRepository.getById(jobId);
    if (!job) {
      return fail("Job not found", 404);
    }
    if (!config.canTransition(job.status)) {
      return fail(config.conflictMessage, 409);
    }

    return ok({ job: config.transition(jobId) });
  } catch (error) {
    rethrowNextError(error);
    return fail(error instanceof Error ? error.message : config.fallbackError, 400);
  }
}
