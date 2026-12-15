import { jobRepository } from "@/lib/db/repositories";
import { systemErrorFields, systemLog } from "@/lib/logger";
import type { SyncJobRow } from "@/lib/types";
import { updateWorkerDiagnostics, withWorkerDiagnosticStage } from "@/lib/worker-diagnostics";

export class JobExecutionError extends Error {
  constructor(readonly code: "control_changed" | "operation_timeout", readonly phase: string) {
    super(`${code}: ${phase}`);
    this.name = "JobExecutionError";
  }
}

// The deadline measures inactivity, so large media transfers can continue while making progress.
const OPERATION_IDLE_TIMEOUT_MS = 120_000;

export class JobExecution {
  private lastProgressAt = Date.now();
  private failedOperation?: { phase: string; sourceMessageId: number | null };
  sourceMessageId: number | null = null;

  constructor(
    private readonly job: SyncJobRow,
    private readonly workerId: string,
    private readonly heartbeat: (details: Record<string, unknown>) => void,
  ) {
    updateWorkerDiagnostics({ jobId: job.id, accountId: job.account_id, phase: "job_setup", mainStage: "processing" });
  }

  log(level: "info" | "warn" | "error", event: string, fields: Parameters<typeof systemLog>[2] = {}) {
    withWorkerDiagnosticStage("log_write", () => systemLog(level, event, {
      workerId: this.workerId, jobId: this.job.id, accountId: this.job.account_id,
      sourceMessageId: this.sourceMessageId, ...fields,
    }));
  }

  errorFields(error: unknown) {
    return { sourceMessageId: this.sourceMessageId, ...this.failedOperation, ...systemErrorFields(error) };
  }

  assertActive() {
    updateWorkerDiagnostics({ sourceMessageId: this.sourceMessageId });
    const current = withWorkerDiagnosticStage("control_read", () => jobRepository.getById(this.job.id));
    if (!current || current.status !== "running" || current.worker_id !== this.workerId || current.cancel_requested_at) {
      this.log("info", "job_control_detected", {
        status: current?.status ?? "missing", actualWorkerId: current?.worker_id ?? null,
        cancelRequested: Boolean(current?.cancel_requested_at),
        jobUpdatedAgeMs: current ? Date.now() - Date.parse(current.updated_at) : null,
      });
      throw new JobExecutionError("control_changed", "control_check");
    }
  }

  progress(sourceMessageId = this.sourceMessageId) {
    this.lastProgressAt = Date.now();
    updateWorkerDiagnostics({ lastProgressAt: new Date(this.lastProgressAt).toISOString(), sourceMessageId });
  }

  async run<T>(phase: string, operation: () => Promise<T>, options: {
    timeoutMs?: number;
    interruptible?: boolean;
    checkControl?: boolean;
    sourceMessageId?: number;
  } = {}): Promise<T> {
    this.failedOperation = undefined;
    const context = { phase, sourceMessageId: options.sourceMessageId ?? this.sourceMessageId };
    updateWorkerDiagnostics({ phase, operationStartedAt: new Date().toISOString(), mainStage: "processing" });
    if (options.checkControl !== false) this.assertActive();
    const startedAt = Date.now();
    this.progress(context.sourceMessageId);
    let lastReportAt = startedAt;
    let timer: ReturnType<typeof setInterval> | undefined;
    this.log("info", "operation_started", context);
    updateWorkerDiagnostics({ mainStage: "operation", stageStartedAt: new Date().toISOString() });
    try {
      const result = await Promise.race([
        Promise.resolve().then(operation),
        new Promise<never>((_, reject) => {
          timer = setInterval(() => {
            const now = Date.now();
            const details = {
              ...context,
              elapsedMs: now - startedAt, idleMs: now - this.lastProgressAt,
            };
            try {
              if (options.checkControl !== false && options.interruptible !== false) this.assertActive();
              if (details.idleMs >= (options.timeoutMs ?? OPERATION_IDLE_TIMEOUT_MS)) {
                throw new JobExecutionError("operation_timeout", phase);
              }
              if (now - lastReportAt >= 10_000) {
                this.heartbeat(details);
                const current = withWorkerDiagnosticStage("progress_read", () => jobRepository.getById(this.job.id));
                this.log("info", "operation_waiting", {
                  ...details, status: current?.status ?? "missing",
                  processedMessages: current?.processed_messages ?? 0,
                  nextMessageId: current?.next_message_id ?? null,
                });
                lastReportAt = now;
              }
            } catch (error) {
              reject(error);
            }
          }, 1_000);
        }),
      ]);
      this.log("info", "operation_completed", { ...context, elapsedMs: Date.now() - startedAt });
      return result;
    } catch (error) {
      this.failedOperation = context;
      const fields = this.errorFields(error);
      const event = error instanceof JobExecutionError ? error.code : fields.kind ? "operation_flood_wait" : "operation_failed";
      this.log(event === "control_changed" ? "info" : "warn", event, { elapsedMs: Date.now() - startedAt, ...fields });
      throw error;
    } finally {
      clearInterval(timer);
      updateWorkerDiagnostics({ phase: "processing", operationStartedAt: null, mainStage: "processing", stageStartedAt: new Date().toISOString() });
    }
  }
}
