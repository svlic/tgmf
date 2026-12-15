import { afterAll, describe, expect, it, vi } from "vitest";
import { access, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Api } from "telegram/tl";
import { FloodWaitError, SlowModeWaitError } from "telegram/errors";
import type { CustomFile } from "telegram/client/uploads";
import { getDb } from "@/lib/db/client";
import { accountRepository, jobRepository, transferRecordRepository } from "@/lib/db/repositories";
import {
  partitionCaptionedAlbumMessages,
  type CaptionSelectableMessage,
} from "@/lib/telegram/album-policy";
import {
  ADAPTIVE_FLOOD_BACKOFF_MAX_MS,
  ADAPTIVE_RECOVERY_MIN_SENDS,
  ADAPTIVE_RECOVERY_SUCCESS_STREAK,
  ADAPTIVE_RECOVERY_WINDOW_MS,
  FLOOD_WAIT_COOLDOWN_BUFFER_SECONDS,
  computeFloodWaitCooldownMs,
  computeNextAdaptiveIntervalMs,
  computeRecoveredAdaptiveIntervalMs,
  getTelegramFloodWaitInfo,
  getTelegramFloodWaitSeconds,
  shouldTriggerAdaptiveRecovery,
} from "@/lib/telegram/flood-wait";
import { TELEGRAM_READ_INTERVAL_MS } from "@/lib/constants";
import {
  filterCopyMessagesPendingTransfer,
  mapForwardResponse,
  processJob,
  resolveSyncJobFinalStatus,
  resolveTelegramAttemptIntervalMs,
  shouldRecordTelegramSuccess,
} from "@/lib/telegram/service";

vi.mock("@/lib/telegram/client", () => ({ createTelegramClient: vi.fn() }));
import { createTelegramClient } from "@/lib/telegram/client";

describe("processJob album policy", () => {
  vi.stubEnv("DATABASE_URL", ":memory:");
  afterAll(() => {
    getDb().close();
    vi.unstubAllEnvs();
  });

  it.each(["connect", "fetch_messages", "forward"] as const)("bounds a hung %s and preserves uncertain album deliveries", async (phase) => {
    vi.useFakeTimers();
    try {
      let finishRequest!: (value: never) => void;
      const hangingRequest = new Promise<never>((resolve) => { finishRequest = resolve; });
      const messages = [
        { id: 10, groupedId: "album" }, { id: 11, groupedId: "album" }, { id: 12 },
      ].map((message) => Object.assign(Object.create(Api.Message.prototype), message) as Api.Message);
      const attempted: number[][] = [];
      const client = {
        connect: async () => phase === "connect" ? hangingRequest : undefined,
        disconnect: async () => undefined,
        getMessages: async () => phase === "fetch_messages" ? hangingRequest : messages,
        forwardMessages: async (_peer: string, options: { messages: number[] }) => {
          attempted.push(options.messages);
          return hangingRequest;
        },
      };
      vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
      const account = accountRepository.create({ label: "timeout", phoneNumber: "+10000000070" })!;
      const created = jobRepository.create({
        accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
        startMessageId: 10, endMessageId: 12, mode: "forward", jobOrder: "asc",
        albumStrategy: "full_group", delaySeconds: 0,
      })!;
      const job = jobRepository.setStatus(created.id, "running", { worker_id: "test-worker" })!;
      const heartbeats: unknown[] = [];
      const result = expect(processJob(job, "test-worker", (details) => heartbeats.push(details)))
        .rejects.toMatchObject({ code: "operation_timeout", phase });
      await vi.advanceTimersByTimeAsync(120_000);
      await result;
      jobRepository.failIfRunningByWorker({ jobId: job.id, workerId: "test-worker", errorMessage: "operation_timeout" });
      // Both read/connect and forward timeouts defer the job back to pending with backoff so it auto-continues
      // after Worker restart; forward timeouts additionally isolate the uncertain album as terminal warn.
      expect(jobRepository.getById(job.id)).toMatchObject({
        status: "pending",
        worker_id: null,
        consecutive_transient_errors: 1,
        last_error_code: "transient_retry_scheduled",
      });
      expect(heartbeats.length).toBeGreaterThan(1);
      expect(attempted).toEqual(phase === "forward" ? [[10, 11]] : []);
      for (const id of [10, 11]) {
        const record = transferRecordRepository.getByJobAndSourceMessageId(job.id, id);
        if (phase === "forward") {
          expect(record).toMatchObject({ status: "warn", target_message_id: null });
          expect(record?.error_reason).toContain("delivery is unknown");
        } else expect(record).toBeNull();
      }
      expect(transferRecordRepository.getByJobAndSourceMessageId(job.id, 12)).toBeNull();
      // A late RPC response cannot turn an uncertain delivery into a local success or continue the job.
      finishRequest([{ id: 110 }, { id: 111 }] as never);
      await vi.advanceTimersByTimeAsync(0);
      expect(jobRepository.getById(job.id)?.succeeded_messages).toBe(0);
      expect(attempted).toHaveLength(phase === "forward" ? 1 : 0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops a hanging read after pause/resume and lets the queued run continue", async () => {
    vi.useFakeTimers();
    try {
      const message = Object.assign(Object.create(Api.Message.prototype), { id: 10, message: "text" }) as Api.Message;
      let reading = false;
      let hang = true;
      const deliveries: number[][] = [];
      const client = {
        connect: async () => undefined, disconnect: async () => undefined,
        getMessages: async () => {
          reading = true;
          return hang ? new Promise<never>(() => undefined) : [message];
        },
        forwardMessages: async (_peer: string, options: { messages: number[] }) => {
          deliveries.push(options.messages);
          return [{ id: 110 }];
        },
      };
      vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
      const account = accountRepository.create({ label: "resume-read", phoneNumber: "+10000000071" })!;
      const created = jobRepository.create({
        accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
        startMessageId: 10, endMessageId: 10, mode: "forward", jobOrder: "asc",
        albumStrategy: "full_group", delaySeconds: 0,
      })!;
      const job = jobRepository.setStatus(created.id, "running", { worker_id: "test-worker" })!;
      const running = processJob(job, "test-worker", () => undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(reading).toBe(true);
      jobRepository.requestPause(job.id);
      jobRepository.requestResume(job.id);
      await vi.advanceTimersByTimeAsync(1_000);
      await running;
      expect(jobRepository.getById(job.id)).toMatchObject({ status: "pending", processed_messages: 0 });
      expect(deliveries).toEqual([]);
      hang = false;
      const claimed = jobRepository.claimNext("test-worker")!;
      expect(claimed.id).toBe(job.id);
      await processJob(claimed, "test-worker", () => undefined);
      expect(deliveries).toEqual([[10]]);
      expect(jobRepository.getById(job.id)).toMatchObject({ status: "completed", succeeded_messages: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not send another copy album member after pause/resume during a send", async () => {
    const messages = [10, 11].map((id) => Object.assign(Object.create(Api.Message.prototype), {
      id, groupedId: "album", message: "text",
    }) as Api.Message);
    const account = accountRepository.create({ label: "resume-copy", phoneNumber: "+10000000072" })!;
    const created = jobRepository.create({
      accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
      startMessageId: 10, endMessageId: 11, mode: "copy", jobOrder: "asc",
      albumStrategy: "full_group", delaySeconds: 0,
    })!;
    let sends = 0;
    const client = {
      connect: async () => undefined, disconnect: async () => undefined,
      getMessages: async () => messages,
      sendMessage: async () => {
        sends += 1;
        jobRepository.requestPause(created.id);
        jobRepository.requestResume(created.id);
        return { id: 110 };
      },
    };
    vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
    const job = jobRepository.setStatus(created.id, "running", { worker_id: "test-worker" })!;
    const phases: Record<string, unknown>[] = [];
    await processJob(job, "test-worker", (details) => { if (details?.phase) phases.push(details); });
    expect(sends).toBe(1);
    expect(phases.filter((details) => details.phase === "send_text" || details.phase === "sent_text")).toEqual([
      { phase: "send_text", sourceMessageId: 10 },
      { phase: "sent_text", sourceMessageId: 10 },
      { phase: "send_text", sourceMessageId: 11 },
    ]);
    expect(jobRepository.getById(job.id)).toMatchObject({ status: "pending", succeeded_messages: 1, processed_messages: 1 });
    expect(transferRecordRepository.getByJobAndSourceMessageId(job.id, 10)?.status).toBe("sent");
    expect(transferRecordRepository.getByJobAndSourceMessageId(job.id, 11)).toBeNull();
  });

  it.each([
    { order: "asc" as const, results: [14, 10, 12, 10, 9, 16], expected: [10, 12, 14] },
    { order: "desc" as const, results: [12, 14, 10, 12, 9, 16], expected: [14, 12, 10] },
    { order: "asc" as const, results: [], expected: [] },
  ])("executes search selections in $order order for $expected", async ({ order, results, expected }) => {
    const deliveries: number[] = [];
    const client = {
      connect: async () => undefined, disconnect: async () => undefined,
      getMessages: async (_peer: string, options: { search?: string; ids?: number[] }) =>
        options.search
          ? [...results.map((id) => ({ id })), null, undefined]
          : (options.ids ?? []).map((id) => Object.assign(Object.create(Api.Message.prototype), { id, message: "text" }) as Api.Message),
      forwardMessages: async (_peer: string, options: { messages: number[] }) => {
        deliveries.push(...options.messages);
        return options.messages.map((id) => ({ id: id + 100 }));
      },
    };
    vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
    const account = accountRepository.create({ label: "search-plan", phoneNumber: "+10000000075" })!;
    const created = jobRepository.create({
      accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
      selection: "search", searchQuery: " search phrase ", startMessageId: 10, endMessageId: 14,
      mode: "forward", jobOrder: order, albumStrategy: "full_group", delaySeconds: 0,
    })!;
    const job = jobRepository.setStatus(created.id, "running", { worker_id: "test-worker" })!;
    const plans: Array<{ total: number; next: number | null }> = [];
    await processJob(job, "test-worker", () => {
      const current = jobRepository.getById(job.id)!;
      plans.push({ total: current.total_messages, next: current.next_message_id });
    });
    expect(deliveries).toEqual(expected);
    if (expected.length > 0) expect(plans[0]).toEqual({ total: 3, next: expected[0] });
    expect(jobRepository.getById(job.id)).toMatchObject({
      status: "completed", total_messages: expected.length, processed_messages: expected.length,
      succeeded_messages: expected.length, failed_messages: 0, next_message_id: null,
    });
    for (const id of expected) {
      expect(transferRecordRepository.getByJobAndSourceMessageId(job.id, id)).toMatchObject({
        status: "sent", target_message_id: id + 100,
      });
    }
  });

  it("schedules FloodWait encountered during search before processing messages", async () => {
    const client = {
      connect: async () => undefined, disconnect: async () => undefined,
      getMessages: async () => {
        throw new Error("private search phrase", { cause: new FloodWaitError({ capture: 600 }) });
      },
    };
    vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
    const account = accountRepository.create({ label: "search-wait", phoneNumber: "+10000000073" })!;
    const created = jobRepository.create({
      accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
      selection: "search", searchQuery: "private search phrase", mode: "forward", jobOrder: "asc",
      albumStrategy: "full_group", delaySeconds: 0,
    })!;
    const job = jobRepository.setStatus(created.id, "running", { worker_id: "test-worker" })!;
    await processJob(job, "test-worker", () => undefined);
    expect(jobRepository.getById(job.id)).toMatchObject({
      status: "pending", flood_wait_events: 1, processed_messages: 0, send_attempts: 0, last_error_message: "FLOOD_WAIT_600",
    });
    expect(Date.parse(accountRepository.getById(account.id)!.flood_wait_until!)).toBeGreaterThan(Date.now());
    expect(accountRepository.getById(account.id)?.pacing_hold_until).toBeNull();
  });

  it("keeps GetHistory backoff across clean sends and escalates repeated short waits", async () => {
    vi.useFakeTimers();
    try {
      const account = accountRepository.create({ label: "history", phoneNumber: "+10000000079" })!;
      const job = jobRepository.create({
        accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
        startMessageId: 1, endMessageId: 201, mode: "forward", jobOrder: "asc",
        albumStrategy: "captioned_only", delaySeconds: 0, keywordWhitelist: ["keep"],
      })!;
      const reads: number[] = [];
      const sends: number[] = [];
      const client = {
        connect: async () => undefined, disconnect: async () => undefined,
        getMessages: async () => {
          reads.push(Date.now());
          if (reads.length === 1 || reads.length === 3) throw new FloodWaitError({ capture: reads.length === 1 ? 23 : 8 });
          const start = reads.length === 2 ? 1 : 101;
          return reads.length === 5 ? [] : Array.from({ length: 100 }, (_, i) =>
            Object.assign(Object.create(Api.Message.prototype), { id: start + i, message: i < 10 ? "keep" : "skip" }));
        },
        forwardMessages: async (_peer: string, options: { messages: number[] }) => {
          sends.push(Date.now());
          return options.messages.map((id) => ({ id: id + 500 }));
        },
      };
      vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
      const run = () => processJob(jobRepository.setStatus(job.id, "running", { worker_id: "worker" })!, "worker", () => undefined);
      await run();
      await vi.advanceTimersByTimeAsync(25_000);
      const second = run();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(reads[2] - reads[1]).toBe(3_000);
      await second;
      await vi.advanceTimersByTimeAsync(10_000);
      const third = run();
      await vi.advanceTimersByTimeAsync(4_500);
      await third;
      expect(reads[4] - reads[3]).toBe(4_500);
      expect(sends).toEqual([...Array(10).fill(reads[1]), ...Array(10).fill(reads[3])]);
      expect(jobRepository.getById(job.id)).toMatchObject({ status: "completed", flood_wait_events: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("allows a pacing wait longer than the network deadline", async () => {
    vi.useFakeTimers();
    try {
      const messages = [10, 11].map((id) =>
        Object.assign(Object.create(Api.Message.prototype), { id, message: "text" }) as Api.Message,
      );
      const account = accountRepository.create({ label: "slow-pacing", phoneNumber: "+10000000074" })!;
      const created = jobRepository.create({
        accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
        startMessageId: 10, endMessageId: 11, mode: "forward", jobOrder: "asc",
        albumStrategy: "full_group", delaySeconds: 150,
      })!;
      const client = {
        connect: async () => undefined, disconnect: async () => undefined,
        getMessages: async () => messages, forwardMessages: async (_peer: string, options: { messages: number[] }) => options.messages.map((id) => ({ id: id + 100 })),
      };
      vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
      const job = jobRepository.setStatus(created.id, "running", { worker_id: "test-worker" })!;
      const result = processJob(job, "test-worker", () => undefined);
      await vi.advanceTimersByTimeAsync(150_000);
      await result;
      expect(jobRepository.getById(job.id)).toMatchObject({ status: "completed", succeeded_messages: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { allowedMediaTypes: [] as const, sentIds: [10, 11, 12] },
    { allowedMediaTypes: ["photo"] as const, sentIds: [10] },
    { allowedMediaTypes: ["text"] as const, sentIds: [11] },
  ])("filters standalone messages with $allowedMediaTypes without applying album policy", async ({ allowedMediaTypes, sentIds }) => {
    const messages = [
      { id: 10, message: "", media: new Api.MessageMediaPhoto({}) },
      { id: 11, message: "standalone text" },
      { id: 12, message: "" },
    ].map((message) => Object.assign(Object.create(Api.Message.prototype), message) as Api.Message);
    const deliveries: number[][] = [];
    const client = {
      connect: async () => undefined,
      disconnect: async () => undefined,
      getMessages: async () => messages,
      forwardMessages: async (_peer: string, options: { messages: number[] }) => {
        deliveries.push(options.messages);
        return options.messages.map((id) => ({ id: id + 100 }));
      },
    };
    vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
    const account = accountRepository.create({ label: "standalone-filter", phoneNumber: "+10000000004" })!;
    const created = jobRepository.create({
      accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
      startMessageId: 10, endMessageId: 12, mode: "forward", jobOrder: "asc",
      albumStrategy: "captioned_only", delaySeconds: 0, allowedMediaTypes: [...allowedMediaTypes],
    })!;
    const job = jobRepository.setStatus(created.id, "running", { worker_id: "test-worker" })!;
    await processJob(job, "test-worker", () => undefined);
    expect(deliveries).toEqual(sentIds.map((id) => [id]));
    expect(jobRepository.getById(job.id)).toMatchObject({
      status: "completed", processed_messages: 3, failed_messages: 0,
      succeeded_messages: sentIds.length, skipped_messages: 3 - sentIds.length,
    });
    for (const message of messages) {
      expect(transferRecordRepository.getByJobAndSourceMessageId(job.id, message.id)).toMatchObject({
        status: sentIds.includes(message.id) ? "sent" : "skipped",
        error_reason: sentIds.includes(message.id) ? null : "Skipped by media type filter",
      });
    }
  });

  it.each([
    { name: "photo", photo: true, streaming: false, failUpload: false },
    { name: "streamable video", photo: false, streaming: true, failUpload: false },
    { name: "non-streamable video", photo: false, streaming: false, failUpload: false },
    { name: "failed video upload", photo: false, streaming: true, failUpload: true },
  ])("preserves copy upload metadata and temporary cleanup for $name", async (scenario) => {
    const attributes = [
      new Api.DocumentAttributeFilename({ fileName: "clip.mp4" }),
      new Api.DocumentAttributeVideo({ duration: 1, w: 64, h: 48, supportsStreaming: scenario.streaming }),
    ];
    const document = Object.assign(Object.create(Api.Document.prototype), { mimeType: "video/mp4", attributes }) as Api.Document;
    const entities = [new Api.MessageEntityBold({ offset: 0, length: 7 })];
    const message = Object.assign(Object.create(Api.Message.prototype), {
      id: 10, message: "caption", entities,
      media: scenario.photo ? new Api.MessageMediaPhoto({}) : new Api.MessageMediaDocument({ document }),
    }) as Api.Message;
    let temporaryPath = "";
    let upload: unknown;
    const client = {
      connect: async () => undefined,
      disconnect: async () => undefined,
      getMessages: async () => [message],
      downloadMedia: async (_message: Api.Message, options: {
        outputFile: string; progressCallback: (downloaded: number, total: number) => void;
      }) => {
        temporaryPath = options.outputFile;
        await writeFile(temporaryPath, "fixture-media");
        options.progressCallback(5, 13);
        return temporaryPath;
      },
      sendFile: async (peer: string, options: {
        file: CustomFile; caption: string; formattingEntities: Api.TypeMessageEntity[];
        attributes?: Api.TypeDocumentAttribute[]; supportsStreaming: boolean; workers: number;
        progressCallback: (progress: number) => void;
      }) => {
        upload = {
          peer, name: options.file.name, size: options.file.size, content: await readFile(options.file.path, "utf8"),
          caption: options.caption, entities: options.formattingEntities, attributes: options.attributes,
          supportsStreaming: options.supportsStreaming, workers: options.workers,
        };
        options.progressCallback(0.4);
        if (scenario.failUpload) throw new Error("upload failed");
        return { id: 913 };
      },
    };
    vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
    const account = accountRepository.create({ label: "copy-metadata", phoneNumber: "+10000000005" })!;
    const created = jobRepository.create({
      accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
      startMessageId: 10, endMessageId: 10, mode: "copy", jobOrder: "asc", albumStrategy: "full_group", delaySeconds: 0,
    })!;
    const job = jobRepository.setStatus(created.id, "running", { worker_id: "test-worker" })!;
    const phases: Record<string, unknown>[] = [];
    await processJob(job, "test-worker", (details) => { if (details?.phase) phases.push(details); });
    expect(phases).toEqual([
      { phase: "download_start", sourceMessageId: 10 },
      { phase: "download_progress", sourceMessageId: 10, mediaBytes: undefined, downloadedBytes: "5", totalBytes: "13" },
      { phase: "download_complete", sourceMessageId: 10, mediaBytes: 13 },
      { phase: "upload_start", sourceMessageId: 10, mediaBytes: 13 },
      { phase: "upload_progress", sourceMessageId: 10, mediaBytes: 13, progress: 0.4 },
      ...(scenario.failUpload ? [] : [{ phase: "sent_media", sourceMessageId: 10, mediaBytes: 13 }]),
    ]);
    expect(upload).toEqual({
      peer: "target", name: scenario.photo ? "telegram-photo-10.jpg" : "clip.mp4", size: 13, content: "fixture-media",
      caption: "caption", entities, attributes: scenario.photo ? undefined : attributes,
      supportsStreaming: scenario.streaming, workers: 1,
    });
    expect(jobRepository.getById(job.id)).toMatchObject({
      status: scenario.failUpload ? "failed" : "completed", processed_messages: 1,
      succeeded_messages: scenario.failUpload ? 0 : 1, failed_messages: scenario.failUpload ? 1 : 0, skipped_messages: 0,
    });
    expect(transferRecordRepository.getByJobAndSourceMessageId(job.id, 10)).toMatchObject({
      status: scenario.failUpload ? "failed" : "sent", target_message_id: scenario.failUpload ? null : 913,
      error_reason: scenario.failUpload ? "upload failed" : null,
    });
    expect(temporaryPath).not.toBe("");
    await expect(access(dirname(temporaryPath))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    { name: "mixed media rejected as a whole", allowedMediaTypes: ["photo"] as const, start: 10, end: 12, sent: false },
    { name: "mixed media accepted as a whole", allowedMediaTypes: ["photo", "other"] as const, start: 10, end: 12, sent: true },
    { name: "lower ID boundary", allowedMediaTypes: [] as const, start: 11, end: 12, sent: false },
    { name: "upper ID boundary", allowedMediaTypes: [] as const, start: 10, end: 11, sent: false },
  ])("forward/full_group is indivisible: $name", async (scenario) => {
    const messages = [
      { id: 10, groupedId: "a", message: "caption", media: new Api.MessageMediaPhoto({}) },
      { id: 11, groupedId: "a", message: "", media: new Api.MessageMediaUnsupported() },
      { id: 12, groupedId: "a", message: "", media: new Api.MessageMediaPhoto({}) },
    ].map((message) => Object.assign(Object.create(Api.Message.prototype), message) as Api.Message);
    const deliveries: number[][] = [];
    const client = {
      connect: async () => undefined,
      disconnect: async () => undefined,
      getMessages: async (_peer: string, options: { ids?: number[] }) =>
        messages.filter((message) => !options.ids || options.ids.includes(message.id)),
      forwardMessages: async (_peer: string, options: { messages: number[] }) => {
        deliveries.push(options.messages);
        return options.messages.map((id) => ({ id: id + 100 }));
      },
    };
    vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
    const account = accountRepository.create({ label: "atomic-group", phoneNumber: "+10000000003" })!;
    const created = jobRepository.create({
      accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
      startMessageId: scenario.start, endMessageId: scenario.end, mode: "forward", jobOrder: "asc",
      albumStrategy: "full_group", delaySeconds: 0, allowedMediaTypes: [...scenario.allowedMediaTypes],
    })!;
    const job = jobRepository.setStatus(created.id, "running", { worker_id: "test-worker" })!;
    await processJob(job, "test-worker", () => undefined);
    expect(deliveries).toEqual(scenario.sent ? [[10, 11, 12]] : []);
    const count = scenario.end - scenario.start + 1;
    expect(jobRepository.getById(job.id)).toMatchObject({
      status: "completed", total_messages: count, processed_messages: count, failed_messages: 0,
      succeeded_messages: scenario.sent ? count : 0, skipped_messages: scenario.sent ? 0 : count,
    });
    for (const message of messages) {
      const record = transferRecordRepository.getByJobAndSourceMessageId(job.id, message.id);
      if (message.id < scenario.start || message.id > scenario.end) {
        expect(record).toBeNull();
      } else {
        expect(record).toMatchObject({ status: scenario.sent ? "sent" : "skipped" });
      }
    }
  });

  for (const mode of ["forward", "copy"] as const) {
    it.each([
      { name: "keyword blacklist", captions: ["", "spam", ""], keywordBlacklist: ["spam"], allowed: false },
      { name: "regex blacklist", captions: ["", "spam", ""], regexBlacklist: ["^spam$"], allowed: false },
      { name: "keyword whitelist", captions: ["", "keep", ""], keywordWhitelist: ["keep"], allowed: true },
      { name: "regex whitelist", captions: ["", "keep", ""], regexWhitelist: ["^keep$"], allowed: true },
      { name: "blacklist precedence across captions", captions: ["keep", "spam", ""], keywordWhitelist: ["keep"], keywordBlacklist: ["spam"], allowed: false },
      { name: "captionless blacklist", captions: ["", "", ""], keywordBlacklist: ["spam"], allowed: true },
      { name: "captionless whitelist", captions: ["", "", ""], keywordWhitelist: ["keep"], allowed: false },
    ])(`${mode}/full_group filters the whole album: $name`, async (scenario) => {
      const messages = [...scenario.captions.map((message, index) => ({ id: 10 + index, groupedId: "a", message })),
        { id: 13, message: "keep" }, { id: 14, message: "spam" },
      ].map((message) => Object.assign(Object.create(Api.Message.prototype), message) as Api.Message);
      const deliveries: number[][] = [];
      const copiedTexts: string[] = [];
      const client = {
        connect: async () => undefined,
        disconnect: async () => undefined,
        getMessages: async (_peer: string, options: { ids?: number[] }) =>
          messages.filter((message) => !options.ids || options.ids.includes(message.id)),
        forwardMessages: async (_peer: string, options: { messages: number[] }) => {
          deliveries.push(options.messages);
          return options.messages.map((id) => ({ id: id + 100 }));
        },
        sendMessage: async (_peer: string, options: { message: string }) => {
          copiedTexts.push(options.message);
          return { id: 200 + copiedTexts.length };
        },
      };
      vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
      const account = accountRepository.create({ label: "group-filter", phoneNumber: "+10000000002" })!;
      const created = jobRepository.create({
        accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
        startMessageId: 10, endMessageId: 14, mode, jobOrder: "desc", albumStrategy: "full_group", delaySeconds: 0,
        keywordWhitelist: scenario.keywordWhitelist, keywordBlacklist: scenario.keywordBlacklist,
        regexWhitelist: scenario.regexWhitelist, regexBlacklist: scenario.regexBlacklist,
      })!;
      const job = jobRepository.setStatus(created.id, "running", { worker_id: "test-worker" })!;
      await processJob(job, "test-worker", () => undefined);
      const sentIds = scenario.allowed ? [10, 11, 12, 13] : [13];
      expect(jobRepository.getById(job.id)).toMatchObject({
        status: "completed", succeeded_messages: sentIds.length, skipped_messages: 5 - sentIds.length, failed_messages: 0,
      });
      for (const message of messages) {
        expect(transferRecordRepository.getByJobAndSourceMessageId(job.id, message.id)).toMatchObject({
          status: sentIds.includes(message.id) ? "sent" : "skipped",
          error_reason: sentIds.includes(message.id) ? null : "Skipped by text filter",
        });
      }
      if (mode === "forward") {
        expect(deliveries).toEqual(scenario.allowed ? [[13], [10, 11, 12]] : [[13]]);
      } else {
        expect(copiedTexts).toEqual(scenario.allowed ? ["keep", ...scenario.captions] : ["keep"]);
      }
    });
  }

  it("preserves source mapping, warnings and diagnostics for a partially mapped album", async () => {
    const messages = [21, 22, 23].map((id) =>
      Object.assign(Object.create(Api.Message.prototype), { id, groupedId: "album", message: "caption" }) as Api.Message,
    );
    const deliveries: number[][] = [];
    const client = {
      connect: async () => undefined,
      disconnect: async () => undefined,
      getMessages: async () => messages,
      forwardMessages: async (_peer: string, options: { messages: number[] }) => {
        deliveries.push(options.messages);
        return [{ id: 901 }, {}, { id: 703 }];
      },
    };
    vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
    const account = accountRepository.create({ label: "partial", phoneNumber: "+10000000001" })!;
    const created = jobRepository.create({
      accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
      startMessageId: 21, endMessageId: 23, mode: "forward", jobOrder: "asc", albumStrategy: "full_group", delaySeconds: 0,
    })!;
    const job = jobRepository.setStatus(created.id, "running", { worker_id: "test-worker" })!;
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await processJob(job, "test-worker", () => undefined);
      expect(deliveries).toEqual([[21, 22, 23]]);
      expect(jobRepository.getById(job.id)).toMatchObject({
        status: "completed", succeeded_messages: 2, skipped_messages: 1, failed_messages: 0,
        local_skips: 0, forward_confirmed: 2, forward_unmapped: 1, send_attempts: 1,
      });
      for (const [id, targetId] of [[21, 901], [22, null], [23, 703]]) {
        expect(transferRecordRepository.getByJobAndSourceMessageId(job.id, id!)).toMatchObject({
          target_message_id: targetId, media_group_id: "album", status: targetId === null ? "warn" : "sent",
          error_reason: targetId === null ? "Telegram did not return a target message id" : null,
        });
      }
      expect(warning.mock.calls.map(([line]) => JSON.parse(line as string))).toMatchObject([{
        event: "forward_mapping_incomplete", level: "warn",
        jobId: job.id, sourceCount: 3, responseCount: 3, mappedCount: 2, unmappedCount: 1,
        sourceMessageIdSample: [21, 22, 23], sourceMessageIdsOmitted: 0,
        mappedTargetMessageIdSample: [901, 703], mappedTargetMessageIdsOmitted: 0,
      }]);
      await processJob(job, "test-worker", () => undefined);
      expect(deliveries).toEqual([[21, 22, 23]]);
    } finally {
      warning.mockRestore();
    }
  });

  for (const mode of ["forward", "copy"] as const) {
    for (const jobOrder of ["asc", "desc"] as const) {
      it.each(["captioned_only", "full_group"] as const)(`${mode}/${jobOrder}/%s preserves transfers and progress`, async (albumStrategy) => {
        const messages = [
          { id: 10, groupedId: "a", message: "" },
          { id: 11, groupedId: "a", message: "caption" },
          { id: 12, groupedId: "a", message: "" },
          { id: 13, groupedId: "b", message: "" },
          { id: 14, groupedId: "b", message: "   " },
          { id: 15, message: "standalone" },
          { id: 16, message: "" },
        ].map((message) => Object.assign(Object.create(Api.Message.prototype), message) as Api.Message);
        const deliveries: number[][] = [];
        const client = {
          connect: async () => undefined,
          disconnect: async () => undefined,
          getMessages: async (_peer: string, options: { ids?: number[] }) =>
            messages.filter((message) => !options.ids || options.ids.includes(message.id)),
          forwardMessages: async (_peer: string, options: { messages: number[] }) => {
            deliveries.push(options.messages);
            return options.messages.map((id) => ({ id: id + 100 }));
          },
          sendMessage: async (_peer: string, options: { message: string }) => {
            // Copy sends text, so retain that observable payload rather than infer source IDs.
            copiedTexts.push(options.message);
            return { id: 200 + copiedTexts.length };
          },
        };
        const copiedTexts: string[] = [];
        vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
        const account = accountRepository.create({ label: "ablation", phoneNumber: "+10000000000" })!;
        const created = jobRepository.create({
          accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
          startMessageId: 10, endMessageId: 16, mode, jobOrder, albumStrategy, delaySeconds: 0,
        })!;
        const job = jobRepository.setStatus(created.id, "running", { worker_id: "test-worker" })!;
        await processJob(job, "test-worker", () => undefined);

        const captionedOnly = albumStrategy === "captioned_only";
        const sentIds = captionedOnly ? [11, 15, 16] : [10, 11, 12, 13, 14, 15, 16];
        expect(jobRepository.getById(job.id)).toMatchObject({
          status: "completed", next_message_id: null, failed_messages: 0,
          succeeded_messages: sentIds.length, skipped_messages: 7 - sentIds.length,
          send_attempts: mode === "copy" ? sentIds.length : captionedOnly ? 3 : 4,
        });
        for (const message of messages) {
          const sent = sentIds.includes(message.id);
          expect(transferRecordRepository.getByJobAndSourceMessageId(job.id, message.id)).toMatchObject({
            status: sent ? "sent" : "skipped",
            media_group_id: message.groupedId ?? null,
            error_reason: sent ? null : "Skipped by captioned_only policy",
          });
        }
        if (mode === "forward") {
          const expected = captionedOnly ? [[11], [15], [16]] : [[10, 11, 12], [13, 14], [15], [16]];
          expect(deliveries).toEqual(jobOrder === "asc" ? expected : expected.reverse());
        } else {
          const expected = captionedOnly ? ["caption", "standalone", ""] : ["", "caption", "", "", "   ", "standalone", ""];
          expect(copiedTexts).toEqual(jobOrder === "asc" ? expected : captionedOnly ? ["", "standalone", "caption"] : ["", "standalone", "", "   ", "", "caption", ""]);
        }
      });
    }
  }

  it.each(["asc", "desc"] as const)("pages range transfers in %s order across large deleted-ID gaps without per-hole RPCs or album refetches", async (jobOrder) => {
    const messages = [
      { id: 100, groupedId: "g1", message: "album 1" },
      { id: 101, groupedId: "g1", message: "" },
      { id: 102, groupedId: "g1", message: "" },
      { id: 50_000, message: "after huge gap" },
      { id: 50_010, groupedId: "g2", message: "album 2" },
      { id: 50_011, groupedId: "g2", message: "" },
    ].map((message) => Object.assign(Object.create(Api.Message.prototype), message) as Api.Message);

    const getMessageCalls: Array<Record<string, unknown>> = [];
    const deliveries: number[][] = [];
    const client = {
      connect: async () => undefined,
      disconnect: async () => undefined,
      getMessages: async (_peer: string, options: { minId?: number; maxId?: number; limit?: number; reverse?: boolean }) => {
        getMessageCalls.push(options);
        const filtered = messages.filter((message) =>
          (options.minId === undefined || message.id > options.minId)
          && (options.maxId === undefined || message.id < options.maxId),
        );
        const ordered = options.reverse
          ? [...filtered].sort((left, right) => left.id - right.id)
          : [...filtered].sort((left, right) => right.id - left.id);
        return options.limit ? ordered.slice(0, options.limit) : ordered;
      },
      forwardMessages: async (_peer: string, options: { messages: number[] }) => {
        deliveries.push(options.messages);
        return options.messages.map((id) => ({ id: id + 100_000 }));
      },
    };
    vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
    const account = accountRepository.create({ label: `sparse-${jobOrder}`, phoneNumber: `+100000009${jobOrder === "asc" ? "1" : "2"}` })!;
    const created = jobRepository.create({
      accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
      startMessageId: 1, endMessageId: 100_000, mode: "forward", jobOrder,
      albumStrategy: "full_group", delaySeconds: 0,
    })!;
    const job = jobRepository.setStatus(created.id, "running", { worker_id: "test-worker" })!;
    await processJob(job, "test-worker", () => undefined);

    // Entire 100,000-ID sparse range with two albums completes in a single history read with zero extra album fetches.
    expect(getMessageCalls).toHaveLength(1);
    expect(deliveries).toEqual(jobOrder === "asc"
      ? [[100, 101, 102], [50_000], [50_010, 50_011]]
      : [[50_010, 50_011], [50_000], [100, 101, 102]]);
    expect(jobRepository.getById(job.id)).toMatchObject({
      status: "completed",
      total_messages: 100_000,
      processed_messages: 100_000,
      succeeded_messages: 6,
      skipped_messages: 100_000 - 6,
      local_skips: 100_000 - 6,
      failed_messages: 0,
      next_message_id: null,
    });
    expect(transferRecordRepository.countForJob(job.id)).toBe(6);
  });

  it.each(["asc", "desc"] as const)("shares the next history page across boundary albums in %s order", async (jobOrder) => {
    const first = jobOrder === "asc" ? 99 : 4;
    const messages = Array.from({ length: 105 }, (_, index) => {
      const id = index + 1;
      const position = jobOrder === "asc" ? id : 106 - id;
      const groupedId = position >= 99 && position <= 102 ? "straddle"
        : position >= 91 && position <= 98 ? `pair-${Math.floor((position - 91) / 2)}` : undefined;
      return Object.assign(Object.create(Api.Message.prototype), {
        id,
        groupedId,
        message: id === 99 ? "straddle caption" : `msg ${id}`,
      }) as Api.Message;
    });
    const getMessageCalls: Array<{ minId?: number; maxId?: number; limit?: number; reverse?: boolean }> = [];
    const deliveries: number[][] = [];
    const client = {
      connect: async () => undefined,
      disconnect: async () => undefined,
      getMessages: async (_peer: string, options: { minId?: number; maxId?: number; limit?: number; reverse?: boolean }) => {
        getMessageCalls.push(options);
        const filtered = messages.filter((message) =>
          (options.minId === undefined || message.id > options.minId)
          && (options.maxId === undefined || message.id < options.maxId),
        );
        const ordered = options.reverse
          ? [...filtered].sort((left, right) => left.id - right.id)
          : [...filtered].sort((left, right) => right.id - left.id);
        return options.limit ? ordered.slice(0, options.limit) : ordered;
      },
      forwardMessages: async (_peer: string, options: { messages: number[] }) => {
        deliveries.push(options.messages);
        return options.messages.map((id) => ({ id: id + 1_000 }));
      },
    };
    vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
    const account = accountRepository.create({ label: "page-edge-album", phoneNumber: "+1000000093" })!;
    const created = jobRepository.create({
      accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
      startMessageId: 1, endMessageId: 105, mode: "forward", jobOrder,
      albumStrategy: "full_group", delaySeconds: 0,
    })!;
    const job = jobRepository.setStatus(created.id, "running", { worker_id: "test-worker" })!;
    await processJob(job, "test-worker", () => undefined);

    expect(deliveries).toContainEqual([first, first + 1, first + 2, first + 3]);
    expect(deliveries.filter((batch) => batch.length === 2)).toHaveLength(4);
    expect(deliveries.flat().sort((a, b) => a - b)).toEqual(messages.map(({ id }) => id));
    expect(getMessageCalls.map(({ limit }) => limit)).toEqual([100, 100]);
    expect(jobRepository.getById(job.id)).toMatchObject({
      status: "completed",
      total_messages: 105,
      processed_messages: 105,
      succeeded_messages: 105,
      skipped_messages: 0,
      failed_messages: 0,
    });
  });

  it("resumes after a sparse gap without double-counting missing IDs", async () => {
    const messages = [
      { id: 10, message: "first" },
      { id: 500, message: "second" },
      { id: 1_000, message: "third" },
    ].map((message) => Object.assign(Object.create(Api.Message.prototype), message) as Api.Message);
    let forwardCount = 0;
    const deliveries: number[][] = [];
    const account = accountRepository.create({ label: "sparse-resume", phoneNumber: "+1000000094" })!;
    const created = jobRepository.create({
      accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
      startMessageId: 1, endMessageId: 1_000, mode: "forward", jobOrder: "asc",
      albumStrategy: "full_group", delaySeconds: 0,
    })!;
    const client = {
      connect: async () => undefined,
      disconnect: async () => undefined,
      getMessages: async (_peer: string, options: { minId?: number; maxId?: number; limit?: number; reverse?: boolean }) => {
        const filtered = messages.filter((message) =>
          (options.minId === undefined || message.id > options.minId)
          && (options.maxId === undefined || message.id < options.maxId),
        );
        const ordered = options.reverse
          ? [...filtered].sort((left, right) => left.id - right.id)
          : [...filtered].sort((left, right) => right.id - left.id);
        return options.limit ? ordered.slice(0, options.limit) : ordered;
      },
      forwardMessages: async (_peer: string, options: { messages: number[] }) => {
        forwardCount += 1;
        if (forwardCount === 2) {
          throw new FloodWaitError({ capture: 2593 });
        }
        deliveries.push(options.messages);
        return options.messages.map((id) => ({ id: id + 5_000 }));
      },
    };
    vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);

    const firstRun = jobRepository.setStatus(created.id, "running", { worker_id: "test-worker" })!;
    await processJob(firstRun, "test-worker", () => undefined);
    const pausedAfterFlood = jobRepository.getById(created.id)!;
    expect(pausedAfterFlood).toMatchObject({
      status: "pending",
      next_message_id: 500,
      succeeded_messages: 1,
      skipped_messages: 498,
    });

    const cooling = accountRepository.getById(account.id)!;
    expect(Date.parse(cooling.pacing_hold_until!) - Date.parse(cooling.flood_wait_until!)).toBe(1_800_000);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(cooling.flood_wait_until!));
      const resumed = jobRepository.setStatus(created.id, "running", { worker_id: "test-worker" })!;
      const resumePromise = processJob(resumed, "test-worker", () => undefined);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(deliveries).toEqual([[10], [500]]);
      await vi.advanceTimersByTimeAsync(1);
      await resumePromise;
    } finally {
      vi.useRealTimers();
    }
    expect(deliveries).toEqual([[10], [500], [1_000]]);
    expect(jobRepository.getById(created.id)).toMatchObject({
      status: "completed",
      total_messages: 1_000,
      processed_messages: 1_000,
      succeeded_messages: 3,
      skipped_messages: 997,
      failed_messages: 0,
    });
  });

  it("applies delaySeconds to sends without throttling reads by the full send delay", async () => {
    vi.useFakeTimers();
    try {
      const messages = [
        { id: 10, message: "first" },
        { id: 11, message: "second" },
      ].map((message) => Object.assign(Object.create(Api.Message.prototype), message) as Api.Message);
      const timestamps: Array<{ kind: string; at: number }> = [];
      let readCalls = 0;
      const client = {
        connect: async () => undefined,
        disconnect: async () => undefined,
        getMessages: async () => {
          readCalls += 1;
          timestamps.push({ kind: "read", at: Date.now() });
          return readCalls === 1 ? [messages[0]] : [messages[1]];
        },
        forwardMessages: async (_peer: string, options: { messages: number[] }) => {
          timestamps.push({ kind: "forward", at: Date.now() });
          return options.messages.map((id) => ({ id: id + 100 }));
        },
      };
      vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
      const account = accountRepository.create({ label: "send-vs-read-delay", phoneNumber: "+1000000095" })!;
      const created = jobRepository.create({
        accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
        startMessageId: 10, endMessageId: 11, mode: "forward", jobOrder: "asc",
        albumStrategy: "full_group", delaySeconds: 10,
      })!;
      const job = jobRepository.setStatus(created.id, "running", { worker_id: "test-worker" })!;
      const runPromise = processJob(job, "test-worker", () => undefined);
      await vi.advanceTimersByTimeAsync(10_000);
      await runPromise;

      expect(timestamps.map((entry) => entry.kind)).toEqual(["read", "forward"]);
      // First forward starts immediately after the read (0ms gap), not after a 10s read-induced delay.
      expect(timestamps[1].at - timestamps[0].at).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("spaces consecutive forwards by delaySeconds while spacing consecutive reads by TELEGRAM_READ_INTERVAL_MS", async () => {
    vi.useFakeTimers();
    try {
      const page1 = Array.from({ length: 100 }, (_, index) =>
        Object.assign(Object.create(Api.Message.prototype), { id: index + 1, message: "" }) as Api.Message,
      );
      const page2 = [
        Object.assign(Object.create(Api.Message.prototype), { id: 101, message: "keep 1" }) as Api.Message,
        Object.assign(Object.create(Api.Message.prototype), { id: 102, message: "keep 2" }) as Api.Message,
      ];
      const readTimes: number[] = [];
      const forwardTimes: number[] = [];
      let pageCalls = 0;
      const client = {
        connect: async () => undefined,
        disconnect: async () => undefined,
        getMessages: async () => {
          pageCalls += 1;
          readTimes.push(Date.now());
          return pageCalls === 1 ? page1 : page2;
        },
        forwardMessages: async (_peer: string, options: { messages: number[] }) => {
          forwardTimes.push(Date.now());
          return options.messages.map((id) => ({ id: id + 1_000 }));
        },
      };
      vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
      const account = accountRepository.create({ label: "read-vs-send-pace", phoneNumber: "+1000000096" })!;
      const created = jobRepository.create({
        accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
        startMessageId: 1, endMessageId: 102, mode: "forward", jobOrder: "asc",
        albumStrategy: "full_group", delaySeconds: 10, keywordWhitelist: ["keep"],
      })!;
      const job = jobRepository.setStatus(created.id, "running", { worker_id: "test-worker" })!;
      const runPromise = processJob(job, "test-worker", () => undefined);
      await vi.advanceTimersByTimeAsync(15_000);
      await runPromise;

      expect(readTimes).toHaveLength(2);
      expect(readTimes[1] - readTimes[0]).toBe(TELEGRAM_READ_INTERVAL_MS);
      expect(forwardTimes).toHaveLength(2);
      expect(forwardTimes[0] - readTimes[1]).toBe(0);
      expect(forwardTimes[1] - forwardTimes[0]).toBe(10_000);
    } finally {
      vi.useRealTimers();
    }
  });
  it("preserves already-copied album progress when FloodWait interrupts mid-album and recovers pacing after a clean streak", async () => {
    const messages = Array.from({ length: 12 }, (_, index) => {
      const id = 10 + index;
      return Object.assign(Object.create(Api.Message.prototype), {
        id,
        groupedId: id <= 12 ? "album-fw" : undefined,
        message: `msg-${id}`,
      }) as Api.Message;
    });
    const copied: string[] = [];
    let sendCalls = 0;
    const client = {
      connect: async () => undefined,
      disconnect: async () => undefined,
      getMessages: async () => messages,
      sendMessage: async (_peer: string, options: { message: string }) => {
        sendCalls += 1;
        if (sendCalls === 2) {
          throw new FloodWaitError({ capture: 20 });
        }
        copied.push(options.message);
        return { id: 300 + copied.length };
      },
    };
    vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
    const account = accountRepository.create({ label: "copy-flood-resume", phoneNumber: "+1000000097" })!;
    const created = jobRepository.create({
      accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
      startMessageId: 10, endMessageId: 21, mode: "copy", jobOrder: "asc",
      albumStrategy: "full_group", delaySeconds: 0,
    })!;

    const firstRun = jobRepository.setStatus(created.id, "running", { worker_id: "test-worker" })!;
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await processJob(firstRun, "test-worker", () => undefined);
      const context = { phase: "send_text", sourceMessageId: 11, rpcCode: 420, kind: "flood_wait", waitSeconds: 20 };
      expect(warning.mock.calls.map(([line]) => JSON.parse(line as string))).toMatchObject([
        { ...context, event: "operation_flood_wait" },
        { ...context, event: "job_flood_wait", floodWaitEvents: 1, pacingScope: "send", cooldownMs: 22000 },
      ]);
    } finally {
      warning.mockRestore();
    }
    // First member (10) succeeded before FloodWait hit member 11.
    expect(jobRepository.getById(created.id)).toMatchObject({
      status: "pending",
      succeeded_messages: 1,
      processed_messages: 1,
      next_message_id: 10,
      flood_wait_events: 1,
    });
    const backedOffInterval = accountRepository.getById(account.id)!.adaptive_interval_ms;
    expect(backedOffInterval).toBe(3_000);

    // Clear cooldown and adaptive interval pacing delay via fake timers on resume.
    vi.useFakeTimers();
    try {
      const resumed = jobRepository.setStatus(created.id, "running", { worker_id: "test-worker" })!;
      const resumePromise = processJob(resumed, "test-worker", () => undefined);
      await vi.advanceTimersByTimeAsync(60_000);
      await resumePromise;
    } finally {
      vi.useRealTimers();
    }

    // Resuming skips already-sent member 10 and sends 11..21 without duplicating counts.
    expect(copied).toEqual(Array.from({ length: 12 }, (_, index) => `msg-${10 + index}`));
    expect(jobRepository.getById(created.id)).toMatchObject({
      status: "completed",
      total_messages: 12,
      processed_messages: 12,
      succeeded_messages: 12,
      failed_messages: 0,
      skipped_messages: 0,
    });
    // 11 consecutive successful sends (>= ADAPTIVE_RECOVERY_SUCCESS_STREAK) decayed adaptive pacing below the backed-off value.
    expect(ADAPTIVE_RECOVERY_SUCCESS_STREAK).toBeLessThanOrEqual(11);
    expect(accountRepository.getById(account.id)!.adaptive_interval_ms).toBeLessThan(backedOffInterval);
  });

  it("retries transient read RPC errors inline without failing the job or skipping messages", async () => {
    vi.useFakeTimers();
    try {
      const messages = [
        { id: 10, message: "hello" },
        { id: 11, message: "world" },
      ].map((message) => Object.assign(Object.create(Api.Message.prototype), message) as Api.Message);
      let readCalls = 0;
      const delivered: number[][] = [];
      const client = {
        connect: async () => undefined,
        disconnect: async () => undefined,
        getMessages: async () => {
          readCalls += 1;
          if (readCalls <= 2) {
            throw Object.assign(new Error("RPC_CALL_FAIL"), { code: 500 });
          }
          return messages;
        },
        forwardMessages: async (_peer: string, options: { messages: number[] }) => {
          delivered.push(options.messages);
          return options.messages.map((id) => ({ id: id + 1_000 }));
        },
      };
      vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
      const account = accountRepository.create({ label: "inline-retry", phoneNumber: "+10000000991" })!;
      const created = jobRepository.create({
        accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
        startMessageId: 10, endMessageId: 11, mode: "forward", jobOrder: "asc",
        albumStrategy: "full_group", delaySeconds: 0,
      })!;
      const job = jobRepository.setStatus(created.id, "running", { worker_id: "test-worker" })!;
      const runPromise = processJob(job, "test-worker", () => undefined);
      await vi.advanceTimersByTimeAsync(10_000);
      await runPromise;

      expect(readCalls).toBe(3);
      expect(delivered).toEqual([[10], [11]]);
      expect(jobRepository.getById(created.id)).toMatchObject({
        status: "completed",
        succeeded_messages: 2,
        failed_messages: 0,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("resumes a timed-out history page from the pending album without duplicating prior sends", async () => {
    vi.useFakeTimers();
    try {
      const messages = [
        { id: 10, message: "standalone" },
        { id: 110, groupedId: "boundary-album" },
      ].map((message) => Object.assign(Object.create(Api.Message.prototype), message) as Api.Message);
      const albumMembers = [
        { id: 110, groupedId: "boundary-album" },
        { id: 111, groupedId: "boundary-album" },
      ].map((message) => Object.assign(Object.create(Api.Message.prototype), message) as Api.Message);
      let albumFetchAttempts = 0;
      const delivered: number[][] = [];
      const client = {
        connect: async () => undefined,
        disconnect: async () => undefined,
        getMessages: async (_peer: string, options: { limit?: number; minId?: number }) => {
          // The album at ID 110 needs the second history page.
          if ((options.minId ?? 0) < 10) {
            return Array.from({ length: 99 }, (_, index) =>
              Object.assign(Object.create(Api.Message.prototype), { id: 10 + index, message: `m${10 + index}` }) as Api.Message,
            ).concat([messages[1]]);
          }
          albumFetchAttempts += 1;
          if (albumFetchAttempts === 1) return new Promise<never>(() => undefined);
          return albumMembers;
        },
        forwardMessages: async (_peer: string, options: { messages: number[] }) => {
          delivered.push(options.messages);
          return options.messages.map((id) => ({ id: id + 5_000 }));
        },
      };
      vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
      const account = accountRepository.create({ label: "album-timeout", phoneNumber: "+10000000992" })!;
      const created = jobRepository.create({
        accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
        startMessageId: 10, endMessageId: 111, mode: "forward", jobOrder: "asc",
        albumStrategy: "full_group", delaySeconds: 0,
      })!;

      const firstRun = jobRepository.setStatus(created.id, "running", { worker_id: "worker-a" })!;
      const firstPromise = expect(processJob(firstRun, "worker-a", () => undefined))
        .rejects.toMatchObject({ code: "operation_timeout", phase: "fetch_messages" });
      await vi.advanceTimersByTimeAsync(121_000);
      await firstPromise;

      // Worker failIfRunningByWorker is a no-op because processJob already deferred the job to pending.
      expect(jobRepository.failIfRunningByWorker({ jobId: created.id, workerId: "worker-a", errorMessage: "operation_timeout: fetch_messages" })).toBe(false);
      const deferred = jobRepository.getById(created.id)!;
      expect(deferred).toMatchObject({
        status: "pending",
        worker_id: null,
        consecutive_transient_errors: 1,
        last_error_code: "transient_retry_scheduled",
      });
      expect(deferred.succeeded_messages).toBe(99);

      // Advance past retry_after (10s) and resume; previously sent 99 messages are not re-sent.
      vi.advanceTimersByTime(10_000);
      const resumed = jobRepository.setStatus(created.id, "running", { worker_id: "worker-b" })!;
      await processJob(resumed, "worker-b", () => undefined);

      expect(albumFetchAttempts).toBe(2);
      expect(delivered.length).toBe(100);
      expect(delivered.at(-1)).toEqual([110, 111]);
      expect(jobRepository.getById(created.id)).toMatchObject({
        status: "completed",
        succeeded_messages: 101,
        failed_messages: 0,
        consecutive_transient_errors: 0,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("defers transient network disconnect during forward without marking the message permanently failed", async () => {
    const messages = [
      { id: 10, message: "first" },
      { id: 11, message: "second" },
    ].map((message) => Object.assign(Object.create(Api.Message.prototype), message) as Api.Message);
    let forwardCalls = 0;
    const delivered: number[][] = [];
    const client = {
      connect: async () => undefined,
      disconnect: async () => undefined,
      getMessages: async () => messages,
      forwardMessages: async (_peer: string, options: { messages: number[] }) => {
        forwardCalls += 1;
        if (forwardCalls === 2) {
          throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        }
        delivered.push(options.messages);
        return options.messages.map((id) => ({ id: id + 2_000 }));
      },
    };
    vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
    const account = accountRepository.create({ label: "net-reset", phoneNumber: "+10000000993" })!;
    const created = jobRepository.create({
      accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
      startMessageId: 10, endMessageId: 11, mode: "forward", jobOrder: "asc",
      albumStrategy: "full_group", delaySeconds: 0,
    })!;

    const firstRun = jobRepository.setStatus(created.id, "running", { worker_id: "worker-1" })!;
    await processJob(firstRun, "worker-1", () => undefined);

    expect(jobRepository.getById(created.id)).toMatchObject({
      status: "pending",
      next_message_id: 11,
      succeeded_messages: 1,
      failed_messages: 0,
      consecutive_transient_errors: 1,
    });
    expect(transferRecordRepository.getByJobAndSourceMessageId(created.id, 11)).toBeNull();

    const resumed = jobRepository.setStatus(created.id, "running", { worker_id: "worker-2" })!;
    await processJob(resumed, "worker-2", () => undefined);

    expect(delivered).toEqual([[10], [11]]);
    expect(jobRepository.getById(created.id)).toMatchObject({
      status: "completed",
      succeeded_messages: 2,
      failed_messages: 0,
      processed_messages: 2,
    });
  });

  it("resumes a failed job, retries failed messages, and reconciles failed_messages to 0 on completion", async () => {
    const messages = [
      { id: 10, message: "ok" },
      { id: 11, message: "flaky" },
    ].map((message) => Object.assign(Object.create(Api.Message.prototype), message) as Api.Message);
    let failSecond = true;
    const delivered: number[][] = [];
    const client = {
      connect: async () => undefined,
      disconnect: async () => undefined,
      getMessages: async () => messages,
      forwardMessages: async (_peer: string, options: { messages: number[] }) => {
        if (failSecond && options.messages.includes(11)) {
          throw new Error("CHAT_WRITE_FORBIDDEN");
        }
        delivered.push(options.messages);
        return options.messages.map((id) => ({ id: id + 3_000 }));
      },
    };
    vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
    const account = accountRepository.create({ label: "resume-failed", phoneNumber: "+10000000994" })!;
    const created = jobRepository.create({
      accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
      startMessageId: 10, endMessageId: 11, mode: "forward", jobOrder: "asc",
      albumStrategy: "full_group", delaySeconds: 0,
    })!;

    const firstRun = jobRepository.setStatus(created.id, "running", { worker_id: "worker-1" })!;
    await processJob(firstRun, "worker-1", () => undefined);

    expect(jobRepository.getById(created.id)).toMatchObject({
      status: "failed",
      succeeded_messages: 1,
      failed_messages: 1,
      processed_messages: 2,
    });

    // User resolves the permission issue and clicks Resume on the failed job.
    failSecond = false;
    jobRepository.requestResume(created.id);
    const resumed = jobRepository.setStatus(created.id, "running", { worker_id: "worker-2" })!;
    await processJob(resumed, "worker-2", () => undefined);

    expect(delivered).toEqual([[10], [11]]);
    expect(jobRepository.getById(created.id)).toMatchObject({
      status: "completed",
      succeeded_messages: 2,
      failed_messages: 0,
      processed_messages: 2,
    });
  });

  it("auto-continues subsequent messages after a forward timeout without resending the uncertain album, and stops on fatal auth errors", async () => {
    vi.useFakeTimers();
    try {
      const messages = [
        { id: 10, groupedId: "album" },
        { id: 11, groupedId: "album" },
        { id: 12, message: "after-timeout" },
      ].map((message) => Object.assign(Object.create(Api.Message.prototype), message) as Api.Message);
      const forwardedBatches: number[][] = [];
      let shouldHang = true;
      const client = {
        connect: async () => undefined,
        disconnect: async () => undefined,
        getMessages: async () => messages,
        forwardMessages: async (_peer: string, options: { messages: number[] }) => {
          forwardedBatches.push(options.messages);
          if (shouldHang) {
            return new Promise<never>(() => undefined);
          }
          return options.messages.map((id) => ({ id: id + 4_000 }));
        },
      };
      vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
      const account = accountRepository.create({ label: "forward-auto-continue", phoneNumber: "+10000000995" })!;
      const created = jobRepository.create({
        accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
        startMessageId: 10, endMessageId: 12, mode: "forward", jobOrder: "asc",
        albumStrategy: "full_group", delaySeconds: 0,
      })!;

      // First run times out forwarding album [10, 11]; marks both as warn and defers to pending.
      const firstRun = jobRepository.setStatus(created.id, "running", { worker_id: "worker-1" })!;
      const firstPromise = expect(processJob(firstRun, "worker-1", () => undefined))
        .rejects.toMatchObject({ code: "operation_timeout", phase: "forward" });
      await vi.advanceTimersByTimeAsync(120_000);
      await firstPromise;

      expect(jobRepository.getById(created.id)).toMatchObject({
        status: "pending",
        worker_id: null,
        consecutive_transient_errors: 1,
        skipped_messages: 2,
      });
      expect(transferRecordRepository.getByJobAndSourceMessageId(created.id, 10)?.status).toBe("warn");
      expect(transferRecordRepository.getByJobAndSourceMessageId(created.id, 11)?.status).toBe("warn");

      // After retry_after, worker automatically continues with message 12 and never resends [10, 11].
      shouldHang = false;
      expect(Date.parse(jobRepository.getById(created.id)!.retry_after!)).toBeGreaterThan(Date.now());
      vi.advanceTimersByTime(10_000);
      expect(Date.parse(jobRepository.getById(created.id)!.retry_after!)).toBeLessThanOrEqual(Date.now());
      const resumed = jobRepository.setStatus(created.id, "running", { worker_id: "worker-2" })!;
      await processJob(resumed, "worker-2", () => undefined);

      expect(forwardedBatches).toEqual([[10, 11], [12]]);
      expect(jobRepository.getById(created.id)).toMatchObject({
        status: "completed",
        succeeded_messages: 1,
        skipped_messages: 2,
        failed_messages: 0,
        processed_messages: 3,
        consecutive_transient_errors: 0,
      });

      // Fatal auth error during connect must NOT auto-defer; it throws so the Worker marks the job failed.
      const authClient = {
        connect: async () => { throw new Error("AUTH_KEY_UNREGISTERED"); },
        disconnect: async () => undefined,
      };
      vi.mocked(createTelegramClient).mockResolvedValue({ client: authClient } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
      const fatalJob = jobRepository.create({
        accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
        startMessageId: 1, endMessageId: 1, mode: "forward", jobOrder: "asc",
        albumStrategy: "full_group", delaySeconds: 0,
      })!;
      const runningFatal = jobRepository.setStatus(fatalJob.id, "running", { worker_id: "worker-fatal" })!;
      await expect(processJob(runningFatal, "worker-fatal", () => undefined)).rejects.toThrow("AUTH_KEY_UNREGISTERED");
      expect(jobRepository.getById(fatalJob.id)?.status).toBe("running");
      expect(jobRepository.failIfRunningByWorker({ jobId: fatalJob.id, workerId: "worker-fatal", errorMessage: "AUTH_KEY_UNREGISTERED" })).toBe(true);
      expect(jobRepository.getById(fatalJob.id)?.status).toBe("failed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("destroys TelegramClient on job completion so GramJS background update loops do not leak", async () => {
    const destroy = vi.fn(async () => undefined);
    const disconnect = vi.fn(async () => undefined);
    const msg = Object.assign(Object.create(Api.Message.prototype), { id: 10, message: "hello" }) as Api.Message;
    const client = {
      connect: async () => undefined,
      disconnect,
      destroy,
      getMessages: async () => [msg],
      forwardMessages: async () => [{ id: 101 }],
    };
    vi.mocked(createTelegramClient).mockResolvedValue({ client } as unknown as Awaited<ReturnType<typeof createTelegramClient>>);
    const account = accountRepository.create({ label: "destroy-check", phoneNumber: "+10000000099" })!;
    const created = jobRepository.create({
      accountId: account.id, sourceChannelRef: "source", targetChannelRef: "target",
      startMessageId: 10, endMessageId: 10, mode: "forward", jobOrder: "asc",
      albumStrategy: "full_group", delaySeconds: 0,
    })!;
    const job = jobRepository.setStatus(created.id, "running", { worker_id: "worker-destroy" })!;
    await processJob(job, "worker-destroy", () => undefined);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(disconnect).not.toHaveBeenCalled();
  });
});

describe("resolveTelegramAttemptIntervalMs", () => {
  it("applies the full read interval independently of the configured send delay", () => {
    expect(resolveTelegramAttemptIntervalMs("read", 5_000, 0)).toBe(TELEGRAM_READ_INTERVAL_MS);
    expect(resolveTelegramAttemptIntervalMs("read", 0, 0)).toBe(1_000);
    expect(resolveTelegramAttemptIntervalMs("read", 5_000, 4_000)).toBe(4_000);
    expect(resolveTelegramAttemptIntervalMs("read", 0, 10_000)).toBe(10_000);
    expect(resolveTelegramAttemptIntervalMs("forward", 5_000, 0)).toBe(5_000);
    expect(resolveTelegramAttemptIntervalMs("send", 5_000, 8_000)).toBe(8_000);
  });
});

describe("filterCopyMessagesPendingTransfer", () => {
  it("excludes album members that already reached a terminal transfer status", () => {
    const messages = [{ id: 10 }, { id: 11 }, { id: 12 }, { id: 13 }];
    const records = new Map<number, { status: string }>([
      [10, { status: "sent" }],
      [11, { status: "failed" }],
      [12, { status: "skipped" }],
      [13, { status: "warn" }],
    ]);

    const pending = filterCopyMessagesPendingTransfer(messages, (id) => records.get(id) ?? null);

    expect(pending).toEqual([{ id: 11 }]);
  });

  it("keeps messages with no record or non-terminal status", () => {
    const messages = [{ id: 1 }, { id: 2 }, { id: 3 }];
    const records = new Map<number, { status: string }>([[2, { status: "failed" }]]);

    const pending = filterCopyMessagesPendingTransfer(messages, (id) => records.get(id) ?? null);

    expect(pending).toEqual(messages);
  });
});

describe("mapForwardResponse", () => {
  it.each([
    { response: [], responseCount: 0, targetIds: [null, null, null] },
    { response: [[{ id: 901 }, {}], [], { id: 703 }], responseCount: 3, targetIds: [901, null, 703] },
  ])("preserves missing IDs and order for $response", ({ response, responseCount, targetIds }) => {
    const sourceMessages = [{ id: 21 }, { id: 22 }, { id: 23 }];
    expect(mapForwardResponse(sourceMessages, response)).toEqual({
      responseCount,
      sent: targetIds.map((targetMessageId, index) => ({ sourceMessage: sourceMessages[index], targetMessageId })),
    });
  });

  it("reports the raw response count when Telegram returns fewer messages than requested", () => {
    // Given
    const sourceMessages = [{ id: 10 }, { id: 11 }, { id: 12 }];

    // When
    const result = mapForwardResponse(sourceMessages, [{ id: 100 }]);

    // Then
    expect(result.responseCount).toBe(1);
    expect(result.sent).toEqual([
      { sourceMessage: sourceMessages[0], targetMessageId: 100 },
      { sourceMessage: sourceMessages[1], targetMessageId: null },
      { sourceMessage: sourceMessages[2], targetMessageId: null },
    ]);
  });

  it("maps GramJS nested batch responses to their source messages", () => {
    // Given
    const sourceMessages = [{ id: 10 }, { id: 11 }];
    const gramJsResponse = [[{ id: 100 }, { id: 101 }]];

    // When
    const result = mapForwardResponse(sourceMessages, gramJsResponse);

    // Then
    expect(result.responseCount).toBe(2);
    expect(result.sent).toEqual([
      { sourceMessage: sourceMessages[0], targetMessageId: 100 },
      { sourceMessage: sourceMessages[1], targetMessageId: 101 },
    ]);
  });
});

describe("shouldRecordTelegramSuccess", () => {
  it("does not record adaptive pacing success after a read", () => {
    // Given
    const attemptKind = "read";

    // When
    const shouldRecord = shouldRecordTelegramSuccess(attemptKind);

    // Then
    expect(shouldRecord).toBe(false);
  });

  it.each(["send", "forward"] as const)("records adaptive pacing success after a successful %s", (attemptKind) => {
    // Given / When
    const shouldRecord = shouldRecordTelegramSuccess(attemptKind);

    // Then
    expect(shouldRecord).toBe(true);
  });
});

describe("resolveSyncJobFinalStatus", () => {
  it("returns completed when no messages failed", () => {
    expect(resolveSyncJobFinalStatus(0)).toBe("completed");
  });

  it("returns failed when at least one message failed", () => {
    expect(resolveSyncJobFinalStatus(1)).toBe("failed");
    expect(resolveSyncJobFinalStatus(3)).toBe("failed");
  });
});

describe("partitionCaptionedAlbumMessages", () => {
  it("selects the captioned album message and marks the rest as skipped", () => {
    const messages: CaptionSelectableMessage[] = [
      { id: 10, message: "" },
      { id: 11, message: "caption" },
      { id: 12 },
    ];

    const result = partitionCaptionedAlbumMessages(messages);

    expect(result.selected).toEqual(messages[1]);
    expect(result.skipped).toEqual([messages[0], messages[2]]);
  });

  it("skips the entire album when no message has a caption", () => {
    const messages: CaptionSelectableMessage[] = [
      { id: 20 },
      { id: 21, message: "   " },
    ];

    const result = partitionCaptionedAlbumMessages(messages);

    expect(result.selected).toBeNull();
    expect(result.skipped).toEqual(messages);
  });
});

describe("getTelegramFloodWaitSeconds", () => {
  it("recognizes serialized waits but rejects unrelated, malformed and cyclic errors", () => {
    expect(getTelegramFloodWaitInfo("rpc: slowmode_wait_9")).toEqual({ kind: "slow_mode", seconds: 9 });
    expect(getTelegramFloodWaitSeconds({ code: "FLOOD_WAIT", seconds: 17 })).toBe(17);
    const cyclic = new Error("unrelated");
    cyclic.cause = cyclic;
    for (const error of [cyclic, "NOT_FLOOD_WAIT_30", "FLOOD_WAIT_1.5", { code: 420, seconds: 1e15 }, { seconds: 3 }]) {
      expect(getTelegramFloodWaitInfo(error)).toBeNull();
    }
  });

  it("detects real GramJS FloodWaitError and SlowModeWaitError instances (using .code = 420)", () => {
    const floodErr = new FloodWaitError({ capture: 42 });
    const slowErr = new SlowModeWaitError({ capture: 15 });

    expect(getTelegramFloodWaitInfo(floodErr)).toEqual({ seconds: 42, kind: "flood_wait" });
    expect(getTelegramFloodWaitInfo(slowErr)).toEqual({ seconds: 15, kind: "slow_mode" });
    expect(getTelegramFloodWaitSeconds(floodErr)).toBe(42);
    expect(getTelegramFloodWaitSeconds(slowErr)).toBe(15);
  });

  it("returns seconds from error object with errorCode 420 and seconds", () => {
    const err = {
      errorCode: 420,
      seconds: 120,
      message: "FLOOD_WAIT_120",
    };
    expect(getTelegramFloodWaitSeconds(err)).toBe(120);
  });

  it("returns seconds from error message containing FLOOD_WAIT_, FLOOD_PREMIUM_WAIT_, or SLOWMODE_WAIT_ patterns", () => {
    expect(getTelegramFloodWaitSeconds(new Error("RPCError: FLOOD_WAIT_300: A wait of 300 seconds is required"))).toBe(300);
    expect(getTelegramFloodWaitSeconds(new Error("FLOOD_PREMIUM_WAIT_25"))).toBe(25);
    expect(getTelegramFloodWaitInfo(new Error("SLOWMODE_WAIT_60"))).toEqual({ seconds: 60, kind: "slow_mode" });
  });

  it("returns seconds from error message containing GramJS wait wording for any RPC", () => {
    expect(getTelegramFloodWaitSeconds(new Error("A wait of 45 seconds is required (caused by ForwardMessagesRequest)"))).toBe(45);
    expect(getTelegramFloodWaitSeconds(new Error("A wait of 18 seconds is required (caused by messages.GetHistory)"))).toBe(18);
  });

  it("returns null for non-flood errors", () => {
    const err = new Error("Some other error");
    expect(getTelegramFloodWaitSeconds(err)).toBeNull();
  });

  it("returns null for null or undefined", () => {
    expect(getTelegramFloodWaitSeconds(null)).toBeNull();
    expect(getTelegramFloodWaitSeconds(undefined)).toBeNull();
  });

  it("caps long FloodWait backoff reasonably and requires sustained clean sends to recover", () => {
    expect(computeFloodWaitCooldownMs(30)).toBe((30 + FLOOD_WAIT_COOLDOWN_BUFFER_SECONDS) * 1_000);
    expect(computeNextAdaptiveIntervalMs({ currentAdaptiveMs: 0, configuredIntervalMs: 0, waitSeconds: 10 })).toBe(3_000);
    expect(computeNextAdaptiveIntervalMs({ currentAdaptiveMs: 0, configuredIntervalMs: 2_000, waitSeconds: 2911 })).toBe(10_000);
    // Repeated flood waits stay capped at ADAPTIVE_FLOOD_BACKOFF_MAX_MS (30s) rather than growing to 300s.
    let interval = 0;
    for (let hit = 0; hit < 10; hit += 1) {
      interval = computeNextAdaptiveIntervalMs({ currentAdaptiveMs: interval, configuredIntervalMs: 2_000, waitSeconds: 2911 });
    }
    expect(interval).toBe(ADAPTIVE_FLOOD_BACKOFF_MAX_MS);
    expect(computeNextAdaptiveIntervalMs({ currentAdaptiveMs: 2_000, configuredIntervalMs: 2_000, waitSeconds: 30, kind: "slow_mode" })).toBe(30_000);

    expect(shouldTriggerAdaptiveRecovery({ successfulSendStreak: 3, cleanWindowElapsedMs: 10_000 })).toBe(false);
    expect(shouldTriggerAdaptiveRecovery({ successfulSendStreak: ADAPTIVE_RECOVERY_MIN_SENDS, cleanWindowElapsedMs: ADAPTIVE_RECOVERY_WINDOW_MS })).toBe(true);
    expect(shouldTriggerAdaptiveRecovery({ successfulSendStreak: ADAPTIVE_RECOVERY_SUCCESS_STREAK, cleanWindowElapsedMs: 5_000 })).toBe(true);

    expect(computeRecoveredAdaptiveIntervalMs({ currentAdaptiveMs: 1_500, configuredIntervalMs: 2_000 })).toBe(0);
    expect(computeRecoveredAdaptiveIntervalMs({ currentAdaptiveMs: 30_000, configuredIntervalMs: 2_000 })).toBe(27_000);
    expect(computeRecoveredAdaptiveIntervalMs({ currentAdaptiveMs: 3_000, configuredIntervalMs: 0 })).toBe(2_400);
  });
});
