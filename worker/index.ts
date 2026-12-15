import { fork, type ChildProcess } from "node:child_process";
import type { SyncJobRow } from "@/lib/types";
import { jobRepository, workerRepository } from "@/lib/db/repositories";
import { WORKER_POLL_INTERVAL_MS } from "@/lib/constants";
import { processJob, WorkerCleanupError } from "@/lib/telegram/service";
import { JobExecutionError } from "@/lib/telegram/job-execution";
import { systemErrorFields, systemLog } from "@/lib/logger";
import { generateId, nowIso, safeErrorMessage, sleep } from "@/lib/runtime-utils";
import { startWorkerDiagnostics, updateWorkerDiagnostics, withWorkerDiagnosticStage } from "@/lib/worker-diagnostics";

const workerId = process.env.WORKER_ID?.trim() || generateId("worker");
const stopDiagnostics = startWorkerDiagnostics(workerId);
const children = new Map<string, ChildProcess>();
let stopped = false;

function heartbeat(status: "idle" | "running" | "stale", currentJobId?: string | null, details?: Record<string, unknown>) {
  withWorkerDiagnosticStage("heartbeat_write", () => workerRepository.heartbeat(workerId, status, currentJobId ?? null, {
    ...details,
    updatedAt: nowIso(),
    pid: process.pid,
  }));
}

async function runJob(job: SyncJobRow) {
  updateWorkerDiagnostics({ jobId: job.id, accountId: job.account_id, sourceMessageId: job.next_message_id, phase: "claimed" });
  systemLog("info", "job_claimed", { workerId, jobId: job.id, accountId: job.account_id, nextMessageId: job.next_message_id });

  try {
    await processJob(job, workerId, (details) => {
      heartbeat("running", job.id, { phase: "processing", ...details });
    });

    const latestJob = jobRepository.getById(job.id);
    heartbeat("idle", null, {
      phase: "job_finished",
      jobId: job.id,
      finalStatus: latestJob?.status ?? "unknown",
    });
    systemLog("info", "job_released", { workerId, jobId: job.id, status: latestJob?.status ?? "unknown" });
  } catch (error) {
    const errorMessage = safeErrorMessage(error);
    const failedByWorker = withWorkerDiagnosticStage("failure_write", () => jobRepository.failIfRunningByWorker({
      jobId: job.id,
      workerId,
      errorMessage,
    }));
    if (failedByWorker) {
      systemLog("error", "job_failed", { workerId, jobId: job.id, ...systemErrorFields(error) });
    } else {
      const latestJob = jobRepository.getById(job.id);
      systemLog("warn", "job_exited_after_deferral", {
        workerId,
        jobId: job.id,
        status: latestJob?.status ?? "missing",
        retryAfter: latestJob?.retry_after ?? null,
        ...systemErrorFields(error),
      });
    }
    heartbeat("idle", null, {
      phase: failedByWorker ? "job_failed" : "job_deferred",
      jobId: job.id,
      errorName: error instanceof Error ? error.name : "UnknownError",
      hasError: true,
    });
    if (error instanceof WorkerCleanupError || (error instanceof JobExecutionError && error.code === "operation_timeout")) {
      // Promise deadlines cannot cancel GramJS internals. Exit to dispose all outstanding sockets/requests.
      heartbeat("stale", null, { phase: "restarting_after_timeout" });
      systemLog("error", "worker_restart_required", { workerId, jobId: job.id });
      process.exit(1);
    }
  }
}

async function main() {
  systemLog("info", "worker_started", { workerId, pid: process.pid });
  const accountId = process.argv[2];
  if (accountId) {
    process.once("disconnect", () => process.exit(1));
    while (!stopped) {
      const job = withWorkerDiagnosticStage("claim_next", () => jobRepository.claimNext(workerId, accountId));
      if (!job) break;
      await runJob(job);
    }
    return;
  }

  updateWorkerDiagnostics({ phase: "scheduler", mainStage: "scheduler" });
  while (!stopped) {
    for (const id of jobRepository.listRunnableAccounts()) {
      // Pause/resume can requeue a job before its previous Telegram connection closes.
      if (children.has(id)) continue;
      const child = fork(__filename, [id], { env: { ...process.env, WORKER_ID: `${workerId}:${id}` } });
      children.set(id, child);
      child.on("error", (error) => systemLog("error", "account_worker_error", { accountId: id, ...systemErrorFields(error) }));
      child.once("close", () => children.delete(id));
    }
    heartbeat("idle", null, { phase: "scheduler", activeAccounts: children.size });
    await sleep(WORKER_POLL_INTERVAL_MS);
  }

  heartbeat("stale", null, { phase: "stopped" });
}

function stop(signal: string) {
  stopped = true;
  systemLog("info", "worker_shutdown_requested", { workerId, signal });
  for (const child of children.values()) child.kill("SIGTERM");
}

process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));

main().catch((error) => {
  systemLog("error", "worker_crashed", { workerId, ...systemErrorFields(error) });
  heartbeat("stale", null, {
    phase: "crashed",
    errorName: error instanceof Error ? error.name : "UnknownError",
    hasError: true,
  });
  process.exitCode = 1;
}).finally(async () => {
  await stopDiagnostics();
  // A fork's IPC listener otherwise keeps the account process alive after its queue drains.
  if (process.send || process.exitCode) process.exit();
});
