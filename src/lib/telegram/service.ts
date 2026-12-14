import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Api } from "telegram/tl";
import { createTelegramClient } from "@/lib/telegram/client";
import {
  accountRepository,
  dialogRepository,
  telegramLoginSessionRepository,
  transferRecordRepository,
  jobRepository,
} from "@/lib/db/repositories";
import { parseAllowedMediaTypeList } from "@/lib/media-types";
import type { AllowedMediaType, DialogCacheRow, SyncJobRow } from "@/lib/types";
import { systemErrorFields } from "@/lib/logger";
import { nowIso, safeErrorMessage, sleep } from "@/lib/runtime-utils";
import {
  filterMessagesByTextFilter,
  isMessageAllowedByTextFilter,
  parseMessageTextFilterFromJob,
} from "@/lib/telegram/message-text-filter";
import { partitionCaptionedAlbumMessages } from "@/lib/telegram/album-policy";
import { collectSearchMessageIds } from "@/lib/telegram/search-message-ids";
import {
  classifyCopyDelivery,
  MISSING_TARGET_MESSAGE_ERROR,
  partitionForwardDeliveries,
} from "@/lib/telegram/transfer-outcome";
import { TELEGRAM_READ_INTERVAL_MS } from "@/lib/constants";
import {
  ADAPTIVE_READ_BACKOFF_MAX_MS,
  getTelegramFloodWaitInfo,
  shouldTriggerAdaptiveRecovery,
} from "@/lib/telegram/flood-wait";
import { AccountSendLimiter } from "@/lib/telegram/send-limiter";
import { JobExecution, JobExecutionError } from "@/lib/telegram/job-execution";
import {
  isTransientTelegramError,
  READ_RPC_MAX_RETRIES,
  READ_RPC_RETRY_BASE_DELAY_MS,
  shouldAutoContinueJobError,
} from "@/lib/telegram/transient-errors";

export type StartLoginResult = {
  loginState: "awaiting_code";
};

type MessageLike = {
  id?: number;
  groupedId?: unknown | null;
  message?: string;
  media?: Api.TypeMessageMedia;
  entities?: Api.TypeMessageEntity[];
  noforwards?: boolean;
};

type ForwardedMessage = {
  sourceMessage: MessageLike & { id: number };
  targetMessageId: number | null;
};

type ForwardResult = {
  sent: ForwardedMessage[];
  skipped: MessageLike[];
  responseCount: number;
};

type DocumentLike = {
  mimeType?: string;
  attributes?: Api.TypeDocumentAttribute[];
};

type CopyPhaseDetails = {
  phase: string;
  sourceMessageId: number;
  mediaBytes?: number;
  downloadedBytes?: string;
  totalBytes?: string;
  progress?: number;
};

type CopyPhaseCallback = (details: CopyPhaseDetails) => void;
type TelegramAttemptKind = "read" | "send" | "forward";
type TelegramAttempt = <T>(kind: TelegramAttemptKind, attempt: () => Promise<T>, sourceMessageIds?: number[], phase?: string) => Promise<T>;

export function shouldRecordTelegramSuccess(kind: TelegramAttemptKind): boolean {
  return kind !== "read";
}

export function resolveTelegramAttemptIntervalMs(
  kind: TelegramAttemptKind,
  configuredSendIntervalMs: number,
  adaptiveIntervalMs: number,
): number {
  if (kind === "read") {
    const readFloorMs = configuredSendIntervalMs > 0 ? Math.min(TELEGRAM_READ_INTERVAL_MS, configuredSendIntervalMs) : 0;
    const boundedReadAdaptiveMs = Math.min(Math.round(Math.max(0, adaptiveIntervalMs) * 0.25), ADAPTIVE_READ_BACKOFF_MAX_MS);
    return Math.max(readFloorMs, boundedReadAdaptiveMs);
  }
  return Math.max(configuredSendIntervalMs, adaptiveIntervalMs);
}

const accountSendLimiter = new AccountSendLimiter(() => Date.now(), sleep);
const accountReadLimiter = new AccountSendLimiter(() => Date.now(), sleep);

export function resolveSyncJobFinalStatus(failedMessages: number): "completed" | "failed" {
  return failedMessages > 0 ? "failed" : "completed";
}

const TERMINAL_TRANSFER_STATUSES = new Set(["sent", "warn", "skipped"]);

export function filterCopyMessagesPendingTransfer<T extends { id: number }>(
  messages: readonly T[],
  getTransferRecord: (sourceMessageId: number) => { status: string } | null,
): T[] {
  return messages.filter((message) => {
    const existing = getTransferRecord(message.id);
    return !existing || !TERMINAL_TRANSFER_STATUSES.has(existing.status);
  });
}

async function disposeTelegramClient(
  client: Pick<Awaited<ReturnType<typeof createTelegramClient>>["client"], "disconnect"> & {
    destroy?: () => Promise<void>;
  },
) {
  // GramJS disconnect() leaves the background _updateLoop alive until destroy() sets _destroyed = true.
  if (typeof client.destroy === "function") {
    await client.destroy();
  } else {
    await client.disconnect();
  }
}

function getTlClassName(value: unknown): string | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const direct = (value as { className?: unknown }).className;
  if (typeof direct === "string") {
    return direct;
  }
  const ctorClassName = (value.constructor as { className?: unknown } | undefined)?.className;
  return typeof ctorClassName === "string" ? ctorClassName : null;
}

export async function testAccountConnectivity(accountId: string) {
  const { client } = await createTelegramClient(accountId);
  try {
    await client.connect();
    const authorized = await client.isUserAuthorized();
    if (!authorized) {
      accountRepository.setLoginState(accountId, "reauth_required", "Not authorized");
      return { authorized: false };
    }

    accountRepository.setLoginState(accountId, "ready", null);
    return { authorized: true };
  } finally {
    await disposeTelegramClient(client);
  }
}

export async function beginPhoneLogin(accountId: string, phoneNumberOverride?: string) {
  const { account, client, session } = await createTelegramClient(accountId);
  const phoneNumber = phoneNumberOverride || account.phone_number;

  try {
    await client.connect();
    const result = await client.sendCode({ apiId: client.apiId, apiHash: client.apiHash }, phoneNumber);

    telegramLoginSessionRepository.save({
      accountId,
      phoneNumber,
      phoneCodeHash: result.phoneCodeHash,
      sessionString: session.save(),
    });
    accountRepository.setLoginState(accountId, "awaiting_code", "Verification code requested");
    return { loginState: "awaiting_code" } satisfies StartLoginResult;
  } finally {
    await disposeTelegramClient(client);
  }
}

export async function completePhoneCodeLogin(accountId: string, phoneCode: string) {
  const loginState = telegramLoginSessionRepository.getActive(accountId);
  if (!loginState) {
    throw new Error("Login session expired. Please restart login.");
  }

  const [{ Api }, { client, session }] = await Promise.all([
    import("telegram/tl"),
    createTelegramClient(accountId, loginState.sessionString),
  ]);

  try {
    await client.connect();
    await client.invoke(
      new Api.auth.SignIn({
        phoneNumber: loginState.phoneNumber,
        phoneCode,
        phoneCodeHash: loginState.phoneCodeHash,
      }),
    );
    const me = await client.getMe();
    accountRepository.saveSession(accountId, session.save(), "ready", me?.id ? String(me.id) : null);
    telegramLoginSessionRepository.delete(accountId);
    return { loginState: "ready" as const };
  } catch (error) {
    if (safeErrorMessage(error).toLowerCase().includes("password")) {
      accountRepository.setLoginState(accountId, "awaiting_password", "2FA password required");
      return { loginState: "awaiting_password" as const };
    }

    throw error;
  } finally {
    await disposeTelegramClient(client);
  }
}

export async function completePasswordLogin(accountId: string, password: string) {
  const loginState = telegramLoginSessionRepository.getActive(accountId);
  if (!loginState) {
    throw new Error("Login session expired. Please restart login.");
  }

  const { client, session } = await createTelegramClient(accountId, loginState.sessionString);
  try {
    await client.connect();
    const me = await client.signInWithPassword(
      { apiId: client.apiId, apiHash: client.apiHash },
      {
        password: async () => password,
        onError: async () => false,
      },
    );
    accountRepository.saveSession(accountId, session.save(), "ready", me?.id ? String(me.id) : null);
    telegramLoginSessionRepository.delete(accountId);
    return { loginState: "ready" as const };
  } finally {
    await disposeTelegramClient(client);
  }
}

function getDialogUsername(entity: unknown) {
  if (entity && typeof entity === "object" && "username" in entity) {
    const username = entity.username;
    return typeof username === "string" && username.length > 0 ? username : null;
  }

  return null;
}

function getDialogEntitySnapshot(entity: unknown) {
  if (!entity || typeof entity !== "object") {
    return null;
  }

  return {
    id: "id" in entity ? String(entity.id) : null,
    username: getDialogUsername(entity),
    firstName: "firstName" in entity && typeof entity.firstName === "string" ? entity.firstName : null,
    lastName: "lastName" in entity && typeof entity.lastName === "string" ? entity.lastName : null,
    title: "title" in entity && typeof entity.title === "string" ? entity.title : null,
    className: entity.constructor.name,
  };
}

function buildDialogSnapshot(dialog: Awaited<ReturnType<Awaited<ReturnType<typeof createTelegramClient>>["client"]["getDialogs"]>>[number]) {
  return {
    id: String(dialog.id),
    title: dialog.title || String(dialog.id),
    isChannel: dialog.isChannel,
    isGroup: dialog.isGroup,
    isUser: dialog.isUser,
    unreadCount: dialog.unreadCount,
    entity: getDialogEntitySnapshot(dialog.entity),
  };
}

export async function refreshDialogs(accountId: string) {
  const { client } = await createTelegramClient(accountId);
  try {
    await client.connect();
    const dialogs = await client.getDialogs({ limit: 100 });
    const rows: Omit<DialogCacheRow, "id" | "account_id" | "fetched_at">[] = dialogs.map((dialog) => {
      const username = getDialogUsername(dialog.entity);
      return {
        peer_id: String(dialog.id),
        title: dialog.title || String(dialog.id),
        username,
        entity_type: dialog.isChannel ? "channel" : dialog.isGroup ? "group" : "user",
        is_public: username ? 1 : 0,
        raw_json: JSON.stringify(buildDialogSnapshot(dialog)),
      };
    });
    dialogRepository.replaceForAccount(accountId, rows);
    accountRepository.setLoginState(accountId, "ready", null);
    return dialogRepository.listForAccount(accountId);
  } finally {
    await disposeTelegramClient(client);
  }
}

function getGroupedIdKey(message: MessageLike) {
  return message.groupedId ? String(message.groupedId) : null;
}

function sortMessagesById(messages: MessageLike[]) {
  return messages.sort((left, right) => (left.id ?? 0) - (right.id ?? 0));
}

function getDocumentFromMessage(message: MessageLike): Api.Document | null {
  if (getTlClassName(message.media) !== "MessageMediaDocument") {
    return null;
  }
  const document = (message.media as Api.MessageMediaDocument).document;
  return getTlClassName(document) === "Document" ? (document as Api.Document) : null;
}

function isPhotoMessage(message: MessageLike) {
  return getTlClassName(message.media) === "MessageMediaPhoto";
}

const COPY_PROGRESS_REPORT_INTERVAL_MS = 2_000;
const COPY_PROGRESS_REPORT_PERCENT_STEP = 5;

function getMessageMediaType(message: MessageLike): AllowedMediaType {
  if (!message.media) {
    return typeof message.message === "string" && message.message.trim().length > 0 ? "text" : "other";
  }
  if (isPhotoMessage(message)) {
    return "photo";
  }

  const document = getDocumentFromMessage(message);
  if (!document) {
    return "other";
  }

  const attributes = document.attributes ?? [];
  if (attributes.some((attribute) => getTlClassName(attribute) === "DocumentAttributeSticker")) {
    return "other";
  }

  const videoAttribute = attributes.find(
    (attribute): attribute is Api.DocumentAttributeVideo => getTlClassName(attribute) === "DocumentAttributeVideo",
  );
  if (videoAttribute) {
    return videoAttribute.roundMessage ? "other" : "video";
  }

  const audioAttribute = attributes.find(
    (attribute): attribute is Api.DocumentAttributeAudio => getTlClassName(attribute) === "DocumentAttributeAudio",
  );
  if (audioAttribute) {
    return audioAttribute.voice ? "voice" : "audio";
  }

  if (attributes.some((attribute) => getTlClassName(attribute) === "DocumentAttributeAnimated")) {
    return "other";
  }

  if (document.mimeType?.startsWith("video/")) {
    return "video";
  }
  if (document.mimeType?.startsWith("audio/")) {
    return "audio";
  }

  return "document";
}

function filterMessagesByAllowedMediaTypes(messages: MessageLike[], allowedMediaTypes: Set<AllowedMediaType>) {
  if (allowedMediaTypes.size === 0) {
    return { allowed: messages, skipped: [] };
  }

  const allowed: MessageLike[] = [];
  const skipped: MessageLike[] = [];

  for (const message of messages) {
    if (allowedMediaTypes.has(getMessageMediaType(message))) {
      allowed.push(message);
    } else {
      skipped.push(message);
    }
  }

  return { allowed, skipped };
}

function getDocumentFilename(document: DocumentLike | null) {
  const filenameAttribute = document?.attributes?.find(
    (attribute): attribute is Api.DocumentAttributeFilename => getTlClassName(attribute) === "DocumentAttributeFilename",
  );

  return filenameAttribute?.fileName ?? null;
}

function filenameHasExtension(filename: string) {
  return /\.[^./\\]+$/.test(filename);
}

function sanitizeTelegramFilename(filename: string) {
  const basename = path.basename(filename).replace(/[\u0000-\u001f\u007f/\\]/g, "_").trim();
  return basename.length > 0 && basename !== "." && basename !== ".." ? basename : null;
}

function assertPathInsideDirectory(filePath: string, directory: string) {
  const resolvedDirectory = path.resolve(directory);
  const resolvedFilePath = path.resolve(filePath);
  if (!resolvedFilePath.startsWith(`${resolvedDirectory}${path.sep}`)) {
    throw new Error("Copy media temp file path escaped its temporary directory");
  }
}

function getExtensionFromMimeType(mimeType: string | undefined) {
  if (!mimeType) {
    return null;
  }

  const [type, subtype] = mimeType.split("/");
  if (!type || !subtype) {
    return null;
  }

  if (type === "video") {
    return subtype === "quicktime" ? "mov" : subtype;
  }
  if (type === "image") {
    return subtype === "jpeg" ? "jpg" : subtype;
  }
  if (type === "audio") {
    return subtype;
  }
  if (mimeType === "application/pdf") {
    return "pdf";
  }

  return null;
}

function buildCopiedMediaFilename(message: MessageLike) {
  if (isPhotoMessage(message)) {
    return `telegram-photo-${message.id}.jpg`;
  }

  const document = getDocumentFromMessage(message);
  const existingName = getDocumentFilename(document);
  const sanitizedName = existingName ? sanitizeTelegramFilename(existingName) : null;
  if (sanitizedName) {
    if (filenameHasExtension(sanitizedName)) {
      return sanitizedName;
    }

    const extension = getExtensionFromMimeType(document?.mimeType);
    return extension ? `${sanitizedName}.${extension}` : sanitizedName;
  }

  const extension = getExtensionFromMimeType(document?.mimeType);
  return extension ? `telegram-media-${message.id}.${extension}` : `telegram-media-${message.id}`;
}

function getVideoAttribute(message: MessageLike) {
  return getDocumentFromMessage(message)?.attributes?.find(
    (attribute): attribute is Api.DocumentAttributeVideo => getTlClassName(attribute) === "DocumentAttributeVideo",
  );
}

function supportsVideoStreaming(message: MessageLike) {
  const videoAttribute = getVideoAttribute(message);
  if (videoAttribute) {
    return videoAttribute.supportsStreaming ?? false;
  }

  const document = getDocumentFromMessage(message);
  return document?.mimeType?.startsWith("video/") ?? false;
}

function createCopyProgressReporter(onPhase: CopyPhaseCallback | undefined, sourceMessageId: number, mediaBytes?: number) {
  let lastReportAt = 0;
  let lastProgressBucket = -1;

  return (details: Omit<CopyPhaseDetails, "sourceMessageId" | "mediaBytes">) => {
    const now = Date.now();
    const progressBucket = typeof details.progress === "number" ? Math.floor(details.progress / COPY_PROGRESS_REPORT_PERCENT_STEP) : -1;
    const shouldReportByProgress = progressBucket >= 0 && progressBucket !== lastProgressBucket;
    const shouldReportByTime = now - lastReportAt >= COPY_PROGRESS_REPORT_INTERVAL_MS;

    if (!shouldReportByProgress && !shouldReportByTime) {
      return;
    }

    lastReportAt = now;
    lastProgressBucket = progressBucket;
    onPhase?.({ ...details, sourceMessageId, mediaBytes });
  };
}

function isMessageInJobRange(message: MessageLike, job: SyncJobRow) {
  return typeof message.id === "number"
    && (job.start_message_id <= 0 || message.id >= job.start_message_id)
    && (job.end_message_id <= 0 || message.id <= job.end_message_id);
}

function isForwardableMessage(message: MessageLike): message is MessageLike & { id: number } {
  return getTlClassName(message) === "Message" && typeof message.id === "number";
}

const MESSAGE_HISTORY_PAGE_SIZE = 100;
const SEARCH_PREFETCH_WINDOW = 100;
const ALBUM_NEARBY_RADIUS = 10;
const CONTROL_CHECK_INTERVAL_MS = 1_000;

function normalizeFetchedMessages(fetched: unknown): MessageLike[] {
  if (Array.isArray(fetched)) {
    return fetched.flatMap((message) => (message ? [message as MessageLike] : []));
  }
  return fetched ? [fetched as MessageLike] : [];
}

function resolveCachedAlbumMessages(
  job: SyncJobRow,
  sourceMessage: MessageLike,
  messagesById: ReadonlyMap<number, MessageLike>,
  knownCompleteLowerBound: number | null,
  knownCompleteUpperBound: number | null,
  hasFullOutsideLowerMargin: boolean,
  hasFullOutsideUpperMargin: boolean,
): MessageLike[] | null {
  const groupedId = getGroupedIdKey(sourceMessage);
  const sourceMessageId = sourceMessage.id;
  if (!groupedId || typeof sourceMessageId !== "number") {
    return [sourceMessage];
  }
  if (knownCompleteLowerBound === null || knownCompleteUpperBound === null) {
    return null;
  }

  const requiredLowerBound = Math.max(1, sourceMessageId - ALBUM_NEARBY_RADIUS);
  const requiredUpperBound = sourceMessageId + ALBUM_NEARBY_RADIUS;
  const lowerCovered = knownCompleteLowerBound <= requiredLowerBound
    || (hasFullOutsideLowerMargin && requiredLowerBound < job.start_message_id);
  const upperCovered = knownCompleteUpperBound >= requiredUpperBound
    || (hasFullOutsideUpperMargin && requiredUpperBound > job.end_message_id);
  if (!lowerCovered || !upperCovered) {
    return null;
  }

  const members: MessageLike[] = [];
  for (const message of messagesById.values()) {
    if (
      typeof message.id === "number"
      && message.id >= requiredLowerBound
      && message.id <= requiredUpperBound
      && getGroupedIdKey(message) === groupedId
      && (job.album_strategy === "full_group" || isMessageInJobRange(message, job))
    ) {
      members.push(message);
    }
  }

  return members.length > 0 ? sortMessagesById(members) : [sourceMessage];
}

function countGapIds(
  fromId: number,
  toId: number,
  terminalSourceIds: ReadonlySet<number>,
): number {
  if (fromId > toId) {
    return 0;
  }
  let count = toId - fromId + 1;
  if (terminalSourceIds.size === 0) {
    return count;
  }
  if (terminalSourceIds.size <= count) {
    for (const id of terminalSourceIds) {
      if (id >= fromId && id <= toId) {
        count -= 1;
      }
    }
    return count;
  }
  for (let id = fromId; id <= toId; id += 1) {
    if (terminalSourceIds.has(id)) {
      count -= 1;
    }
  }
  return count;
}

function findNextRangeCursor(
  job: SyncJobRow,
  terminalSourceIds: ReadonlySet<number>,
  earliestNonTerminalId: number | null,
): { cursorId: number | null; alreadyTerminalPrefixCount: number } {
  const ascending = job.job_order === "asc";
  const persistedResumeCursor = job.next_message_id;
  let initialCursor = ascending ? job.start_message_id : job.end_message_id;

  if (
    typeof persistedResumeCursor === "number"
    && persistedResumeCursor >= job.start_message_id
    && persistedResumeCursor <= job.end_message_id
  ) {
    const hasEarlierNonTerminal = earliestNonTerminalId !== null && (
      ascending
        ? earliestNonTerminalId < persistedResumeCursor
        : earliestNonTerminalId > persistedResumeCursor
    );
    if (!hasEarlierNonTerminal) {
      initialCursor = persistedResumeCursor;
    } else if (
      earliestNonTerminalId >= job.start_message_id
      && earliestNonTerminalId <= job.end_message_id
    ) {
      initialCursor = earliestNonTerminalId;
    }
  }

  let cursorId = initialCursor;
  let alreadyTerminalPrefixCount = 0;
  while (
    (ascending ? cursorId <= job.end_message_id : cursorId >= job.start_message_id)
    && terminalSourceIds.has(cursorId)
  ) {
    cursorId += ascending ? 1 : -1;
    alreadyTerminalPrefixCount += 1;
  }
  const inBounds = ascending ? cursorId <= job.end_message_id : cursorId >= job.start_message_id;
  return {
    cursorId: inBounds ? cursorId : null,
    alreadyTerminalPrefixCount,
  };
}

async function fetchAlbumMessages(
  client: Awaited<ReturnType<typeof createTelegramClient>>["client"],
  job: SyncJobRow,
  sourceMessage: MessageLike,
  telegramAttempt: TelegramAttempt,
) {
  const groupedId = getGroupedIdKey(sourceMessage);
  const sourceMessageId = sourceMessage.id;
  if (!groupedId || !sourceMessageId) {
    return [sourceMessage];
  }

  const nearby = await telegramAttempt("read", () =>
    client.getMessages(job.source_channel_ref, {
      minId: Math.max(0, sourceMessageId - ALBUM_NEARBY_RADIUS),
      maxId: sourceMessageId + ALBUM_NEARBY_RADIUS,
      limit: 25,
    }),
    [], "fetch_album",
  );
  const messages = Array.from(nearby as Iterable<MessageLike>).filter(
    (message) => getGroupedIdKey(message) === groupedId
      && (job.album_strategy === "full_group" || isMessageInJobRange(message, job)),
  );

  return messages.length > 0 ? sortMessagesById(messages) : [sourceMessage];
}

export function mapForwardResponse(
  forwardableMessages: ReadonlyArray<MessageLike & { id: number }>,
  sentMessages: ReadonlyArray<ReadonlyArray<{ readonly id?: number }> | { readonly id?: number }>,
): Pick<ForwardResult, "sent" | "responseCount"> {
  const normalizedMessages = sentMessages.flat();
  return {
    sent: forwardableMessages.map((sourceMessage, index) => {
      const targetMessageId = normalizedMessages[index]?.id;
      return {
        sourceMessage,
        targetMessageId: typeof targetMessageId === "number" ? targetMessageId : null,
      };
    }),
    responseCount: normalizedMessages.length,
  };
}

async function forwardMessages(
  client: Awaited<ReturnType<typeof createTelegramClient>>["client"],
  job: SyncJobRow,
  sourceMessages: MessageLike[],
  telegramAttempt: TelegramAttempt,
): Promise<ForwardResult> {
  const forwardableMessages = sourceMessages.filter(isForwardableMessage);
  const skipped = sourceMessages.filter((message) => !isForwardableMessage(message));
  const sourceMessageIds = forwardableMessages.map((message) => message.id);

  if (sourceMessageIds.length === 0) {
    return { sent: [], skipped, responseCount: 0 };
  }

  const sentMessages = await telegramAttempt(
    "forward",
    () =>
      client.forwardMessages(job.target_channel_ref, {
        fromPeer: job.source_channel_ref,
        messages: sourceMessageIds,
      }),
    sourceMessageIds,
  );

  return {
    ...mapForwardResponse(forwardableMessages, sentMessages),
    skipped,
  };
}

async function copyMessage(
  client: Awaited<ReturnType<typeof createTelegramClient>>["client"],
  job: SyncJobRow,
  message: MessageLike,
  telegramAttempt: TelegramAttempt,
  onPhase?: CopyPhaseCallback,
) {
  if (!message.id) {
    throw new Error("Message missing id");
  }
  if (message.noforwards) {
    throw new Error("Message is protected by Telegram no-forward restrictions");
  }

  const sourceMessageId = message.id;
  const caption = message.message ?? "";
  if (!message.media) {
    onPhase?.({ phase: "send_text", sourceMessageId });
    const result = await telegramAttempt("send", () =>
      client.sendMessage(job.target_channel_ref, {
        message: caption,
        formattingEntities: message.entities,
      }),
      [sourceMessageId], "send_text",
    );
    onPhase?.({ phase: "sent_text", sourceMessageId });
    return result.id ?? null;
  }
  if (getTlClassName(message) !== "Message") {
    throw new Error("Copy media requires a full Telegram message");
  }

  const { CustomFile } = await import("telegram/client/uploads");
  const tempDirectory = await mkdtemp(path.join(tmpdir(), `tgmf-${job.id}-${sourceMessageId}-`));
  const mediaFilename = buildCopiedMediaFilename(message);
  const tempFilePath = path.join(tempDirectory, mediaFilename);
  assertPathInsideDirectory(tempFilePath, tempDirectory);

  try {
    const reportDownloadProgress = createCopyProgressReporter(onPhase, sourceMessageId);
    onPhase?.({ phase: "download_start", sourceMessageId });
    const downloaded = await telegramAttempt("read", () =>
      client.downloadMedia(message as Api.Message, {
        outputFile: tempFilePath,
        progressCallback: (downloadedBytes, totalBytes) => {
          reportDownloadProgress({
            phase: "download_progress",
            downloadedBytes: downloadedBytes.toString(),
            totalBytes: totalBytes.toString(),
          });
        },
      }),
      [], "download_media",
    );
    if (typeof downloaded !== "string" || path.resolve(downloaded) !== path.resolve(tempFilePath)) {
      throw new Error(`Failed to download media from message ${sourceMessageId}`);
    }

    const mediaSize = (await stat(tempFilePath)).size;
    if (mediaSize === 0) {
      throw new Error(`Failed to download media from message ${sourceMessageId}`);
    }

    onPhase?.({ phase: "download_complete", sourceMessageId, mediaBytes: mediaSize });
    const reportUploadProgress = createCopyProgressReporter(onPhase, sourceMessageId, mediaSize);

    onPhase?.({ phase: "upload_start", sourceMessageId, mediaBytes: mediaSize });
    const result = await telegramAttempt("send", () =>
      client.sendFile(job.target_channel_ref, {
        file: new CustomFile(mediaFilename, mediaSize, tempFilePath),
        caption,
        formattingEntities: message.entities,
        attributes: getDocumentFromMessage(message)?.attributes,
        supportsStreaming: supportsVideoStreaming(message),
        workers: 1,
        progressCallback: (progress) => {
          reportUploadProgress({ phase: "upload_progress", progress });
        },
      }),
      [sourceMessageId], "upload_media",
    );
    onPhase?.({ phase: "sent_media", sourceMessageId, mediaBytes: mediaSize });

    return result.id ?? null;
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

export async function processJob(job: SyncJobRow, workerId: string, onHeartbeat: (details?: Record<string, unknown>) => void) {
  const execution = new JobExecution(job, workerId, onHeartbeat);
  const { client } = await createTelegramClient(job.account_id);
  // Surface even short waits to our scheduler instead of silently occupying the only Worker.
  client.floodSleepThreshold = 0;
  const configuredIntervalMs = job.delay_seconds * 1_000;
  let successfulSendStreak = 0;
  let recoveryWindowStartedAt: number | null = null;
  let floodDuringSend = false;
  const telegramAttempt: TelegramAttempt = async (kind, attempt, sourceMessageIds = [], phase = kind) => {
    const maxAttempts = kind === "read" && phase !== "download_media" ? READ_RPC_MAX_RETRIES + 1 : 1;
    for (let attemptNumber = 1; attemptNumber <= maxAttempts; attemptNumber += 1) {
      const account = accountRepository.getById(job.account_id);
      const minimumIntervalMs = resolveTelegramAttemptIntervalMs(
        kind,
        configuredIntervalMs,
        account?.adaptive_interval_ms ?? 0,
      );
      const limiter = kind === "read" ? accountReadLimiter : accountSendLimiter;
      // Only one job executes in this Worker. Keep pacing separate from the network deadline.
      await execution.run("rate_limit", () => limiter.run(job.account_id, minimumIntervalMs, async () => undefined), {
        timeoutMs: minimumIntervalMs + 10_000,
      });
      try {
        const result = await execution.run(phase, async () => {
          if (kind !== "read") {
            const ownsJob = jobRepository.recordSendAttempt({
              jobId: job.id,
              accountId: job.account_id,
              workerId,
              attemptedAt: nowIso(),
              forward: kind === "forward",
            });
            if (!ownsJob) {
              throw new JobExecutionError("control_changed", kind);
            }
          }
          return attempt();
        }, { interruptible: kind === "read" && phase !== "download_media" });
        if (shouldRecordTelegramSuccess(kind)) {
          const completedAt = Date.now();
          successfulSendStreak += 1;
          if (recoveryWindowStartedAt === null) {
            recoveryWindowStartedAt = completedAt;
          }
          if (shouldTriggerAdaptiveRecovery({
            successfulSendStreak,
            cleanWindowElapsedMs: completedAt - recoveryWindowStartedAt,
          })) {
            successfulSendStreak = 0;
            recoveryWindowStartedAt = null;
            accountRepository.recordTelegramSuccess(job.account_id, configuredIntervalMs);
          }
        }
        return result;
      } catch (error) {
        if (kind !== "read") {
          floodDuringSend = getTelegramFloodWaitInfo(error) !== null;
          successfulSendStreak = 0;
          recoveryWindowStartedAt = null;
        }
        if (error instanceof JobExecutionError && error.code === "operation_timeout" && kind !== "read") {
          // A lost response is not evidence of a failed send. Do not automatically resend it on resume.
          let uncertainCount = 0;
          let resolvedFailedCount = 0;
          const uncertainRecords: Parameters<typeof transferRecordRepository.upsertMany>[0][number][] = [];
          for (const sourceMessageId of sourceMessageIds) {
            const existing = transferRecordRepository.getByJobAndSourceMessageId(job.id, sourceMessageId);
            if (existing && TERMINAL_TRANSFER_STATUSES.has(existing.status)) continue;
            if (existing?.status === "failed") {
              resolvedFailedCount += 1;
            }
            uncertainRecords.push({
              jobId: job.id, sourceMessageId, status: "warn",
              errorReason: "Send timed out; Telegram delivery is unknown. Check the target before retrying.",
            });
            uncertainCount += 1;
          }
          transferRecordRepository.upsertMany(uncertainRecords);
          jobRepository.recordProgress(job.id, {
            nextMessageId: execution.sourceMessageId,
            skippedIncrement: uncertainCount,
            resolvedFailedDecrement: resolvedFailedCount,
            resetTransientErrors: false,
            lastErrorCode: "telegram_delivery_unknown",
            lastErrorMessage: "Send timed out; check target messages before retrying",
          });
          execution.log("error", "delivery_unknown", { kind, messageCount: uncertainCount });
          throw error;
        }
        const canRetryRead = kind === "read"
          && phase !== "download_media"
          && attemptNumber < maxAttempts
          && !(error instanceof JobExecutionError)
          && isTransientTelegramError(error);
        if (canRetryRead) {
          const retryDelayMs = READ_RPC_RETRY_BASE_DELAY_MS * attemptNumber;
          execution.log("warn", "read_rpc_retry", {
            phase,
            attempt: attemptNumber,
            maxAttempts,
            retryDelayMs,
            errorMessage: safeErrorMessage(error),
          });
          await execution.run("rate_limit", () => sleep(retryDelayMs), {
            timeoutMs: retryDelayMs + 10_000,
          });
          continue;
        }
        throw error;
      }
    }
    throw new Error(`Unreachable telegramAttempt loop exit for phase ${phase}`);
  };

  try {
    await execution.run("connect", () => client.connect(), { interruptible: false });
    const mediaFilter = new Set(parseAllowedMediaTypeList(job.allowed_media_types));
    const textFilter = parseMessageTextFilterFromJob(job);
    const terminalSourceIds = transferRecordRepository.listTerminalSourceMessageIds(job.id);
    const failedSourceIds = transferRecordRepository.listFailedSourceMessageIds(job.id);
    const groupedMessagesCache = new Map<string, MessageLike[]>();
    const alreadyTransferredFlushThreshold = 50;
    let pendingAlreadyTransferredCount = 0;
    let lastControlCheckAt = 0;

    const assertActiveThrottled = (force = false) => {
      const now = Date.now();
      if (!force && now - lastControlCheckAt < CONTROL_CHECK_INTERVAL_MS) {
        return;
      }
      lastControlCheckAt = now;
      execution.assertActive();
      onHeartbeat();
    };

    const flushAlreadyTransferredProgress = (nextMessageId: number | null) => {
      if (pendingAlreadyTransferredCount === 0) {
        return;
      }

      jobRepository.recordProgress(job.id, {
        nextMessageId,
      });
      pendingAlreadyTransferredCount = 0;
    };

    const markTerminal = (sourceMessageId: number): number => {
      terminalSourceIds.add(sourceMessageId);
      if (failedSourceIds.delete(sourceMessageId)) {
        return 1;
      }
      return 0;
    };

    const processExistingMessage = async (
      sourceMessage: MessageLike & { id: number },
      nextMessageId: number | null,
      resolveAlbum: (message: MessageLike & { id: number }) => Promise<MessageLike[]>,
    ): Promise<boolean> => {
      const messageId = sourceMessage.id;
      execution.sourceMessageId = messageId;
      try {
        assertActiveThrottled();
      } catch (error) {
        flushAlreadyTransferredProgress(nextMessageId);
        throw error;
      }

      if (terminalSourceIds.has(messageId)) {
        pendingAlreadyTransferredCount += 1;
        if (pendingAlreadyTransferredCount >= alreadyTransferredFlushThreshold) {
          flushAlreadyTransferredProgress(nextMessageId);
        }
        return false;
      }

      flushAlreadyTransferredProgress(nextMessageId);

      try {
        const groupedIdKey = getGroupedIdKey(sourceMessage);
        let messagesToForward: MessageLike[] = [sourceMessage];
        if (groupedIdKey) {
          const cachedGroup = groupedMessagesCache.get(groupedIdKey);
          if (cachedGroup) {
            messagesToForward = cachedGroup;
          } else {
            messagesToForward = await resolveAlbum(sourceMessage);
            groupedMessagesCache.set(groupedIdKey, messagesToForward);
          }
        }

        let skippedByAlbumPolicy = 0;
        let resolvedFailedCount = 0;
        const skippedAlbumRecords: Parameters<typeof transferRecordRepository.upsertMany>[0][number][] = [];
        if (job.album_strategy === "captioned_only" && groupedIdKey) {
          const partition = partitionCaptionedAlbumMessages(messagesToForward);
          if (partition.selected && partition.selected.id !== sourceMessage.id) {
            return false;
          }

          partition.skipped.forEach((message) => {
            if (!message.id) {
              return;
            }
            skippedByAlbumPolicy += 1;
            skippedAlbumRecords.push({
              jobId: job.id,
              sourceMessageId: message.id,
              mediaGroupId: groupedIdKey,
              status: "skipped",
              errorReason: "Skipped by captioned_only policy",
            });
            resolvedFailedCount += markTerminal(message.id);
          });
          transferRecordRepository.upsertMany(skippedAlbumRecords);
          if (!partition.selected) {
            jobRepository.recordProgress(job.id, {
              nextMessageId,
              skippedIncrement: skippedByAlbumPolicy,
              resolvedFailedDecrement: resolvedFailedCount,
              localSkipsIncrement: skippedByAlbumPolicy,
            });
            return false;
          }
          messagesToForward = [partition.selected];
        }

        const fullGroup = job.album_strategy === "full_group" && groupedIdKey !== null;
        const skippedByRange = fullGroup && messagesToForward.some((message) => !isMessageInJobRange(message, job))
          ? messagesToForward.filter((message) => isMessageInJobRange(message, job))
          : [];
        if (skippedByRange.length > 0) {
          messagesToForward = [];
        }

        let mediaFilteredMessages = filterMessagesByAllowedMediaTypes(messagesToForward, mediaFilter);
        if (fullGroup && mediaFilteredMessages.skipped.length > 0) {
          mediaFilteredMessages = { allowed: [], skipped: messagesToForward };
        }
        const textFilteredMessages = fullGroup
          ? isMessageAllowedByTextFilter({
              message: messagesToForward.map((message) => message.message?.trim() ?? "").filter(Boolean).join("\n"),
            }, textFilter)
            ? { allowed: mediaFilteredMessages.allowed, skipped: [] }
            : { allowed: [], skipped: mediaFilteredMessages.allowed }
          : filterMessagesByTextFilter(mediaFilteredMessages.allowed, textFilter);
        const filterSkippedMessages = [
          ...skippedByRange.map((message) => ({ message, reason: "Skipped because full album extends outside job ID range" })),
          ...mediaFilteredMessages.skipped.map((message) => ({ message, reason: "Skipped by media type filter" })),
          ...textFilteredMessages.skipped.map((message) => ({ message, reason: "Skipped by text filter" })),
        ];
        const skippedByFilters = filterSkippedMessages.length;
        messagesToForward = textFilteredMessages.allowed;

        const filterSkipRecords: Parameters<typeof transferRecordRepository.upsertMany>[0][number][] = [];
        filterSkippedMessages.forEach(({ message, reason }) => {
          if (!message.id) {
            return;
          }
          filterSkipRecords.push({
            jobId: job.id,
            sourceMessageId: message.id,
            mediaGroupId: getGroupedIdKey(message),
            status: "skipped",
            errorReason: reason,
          });
          resolvedFailedCount += markTerminal(message.id);
        });
        transferRecordRepository.upsertMany(filterSkipRecords);

        if (job.mode === "copy") {
          if (filterSkippedMessages.some(({ message }) => message.id === messageId)) {
            jobRepository.recordProgress(job.id, {
              nextMessageId,
              skippedIncrement: skippedByAlbumPolicy + (messagesToForward.length === 0 ? skippedByFilters : 0),
              resolvedFailedDecrement: resolvedFailedCount,
              localSkipsIncrement: skippedByAlbumPolicy + (messagesToForward.length === 0 ? skippedByFilters : 0),
            });
            return false;
          }
        } else {
          if (messagesToForward.length === 0) {
            jobRepository.recordProgress(job.id, {
              nextMessageId,
              skippedIncrement: skippedByAlbumPolicy + skippedByFilters,
              resolvedFailedDecrement: resolvedFailedCount,
              localSkipsIncrement: skippedByAlbumPolicy + skippedByFilters,
            });
            return false;
          }
        }

        if (job.mode === "forward") {
          const forwardResult = await forwardMessages(client, job, messagesToForward, telegramAttempt);
          const { delivered, undelivered } = partitionForwardDeliveries(forwardResult.sent);
          const recordsToUpsert: Parameters<typeof transferRecordRepository.upsertMany>[0][number][] = [];
          delivered.forEach(({ sourceMessage: forwardedMessage, targetMessageId }) => {
            recordsToUpsert.push({
              jobId: job.id,
              sourceMessageId: forwardedMessage.id,
              targetMessageId,
              mediaGroupId: getGroupedIdKey(forwardedMessage),
              status: "sent",
            });
            resolvedFailedCount += markTerminal(forwardedMessage.id);
          });
          undelivered.forEach(({ sourceMessage: unmappedMessage }) => {
            recordsToUpsert.push({
              jobId: job.id,
              sourceMessageId: unmappedMessage.id,
              mediaGroupId: getGroupedIdKey(unmappedMessage),
              status: "warn",
              errorReason: MISSING_TARGET_MESSAGE_ERROR,
            });
            resolvedFailedCount += markTerminal(unmappedMessage.id);
          });
          forwardResult.skipped.forEach((message) => {
            if (!message.id) {
              return;
            }
            recordsToUpsert.push({
              jobId: job.id,
              sourceMessageId: message.id,
              mediaGroupId: getGroupedIdKey(message),
              status: "skipped",
              errorReason: "Skipped because message is not forwardable",
            });
            resolvedFailedCount += markTerminal(message.id);
          });
          transferRecordRepository.upsertMany(recordsToUpsert);
          jobRepository.recordProgress(job.id, {
            nextMessageId,
            succeededIncrement: delivered.length,
            skippedIncrement: skippedByAlbumPolicy + skippedByFilters + forwardResult.skipped.length + undelivered.length,
            resolvedFailedDecrement: resolvedFailedCount,
            localSkipsIncrement: skippedByAlbumPolicy + skippedByFilters + forwardResult.skipped.length,
            forwardConfirmedIncrement: delivered.length,
            forwardUnmappedIncrement: undelivered.length,
          });
          if (undelivered.length > 0) {
            execution.log("warn", "forward_mapping_incomplete", {
              sourceCount: forwardResult.sent.length,
              responseCount: forwardResult.responseCount,
              mappedCount: delivered.length,
              unmappedCount: undelivered.length,
              sourceMessageIdSample: forwardResult.sent.slice(0, 5).map(({ sourceMessage: item }) => item.id),
              sourceMessageIdsOmitted: Math.max(0, forwardResult.sent.length - 5),
              mappedTargetMessageIdSample: delivered.slice(0, 5).map(({ targetMessageId }) => targetMessageId),
              mappedTargetMessageIdsOmitted: Math.max(0, delivered.length - 5),
            });
          }
        } else {
          const copyableMessages = messagesToForward.filter(
            (message): message is MessageLike & { id: number } => typeof message.id === "number",
          );
          const messageToCopy = copyableMessages.find((message) => message.id === messageId);
          if (!messageToCopy) {
            jobRepository.recordProgress(job.id, {
              nextMessageId,
            });
            return false;
          }

          const pendingCopyMessages = filterCopyMessagesPendingTransfer(copyableMessages, (sourceMessageId) =>
            terminalSourceIds.has(sourceMessageId) ? { status: "sent" } : null,
          );

          let copiedCount = 0;
          let copyFailureCount = 0;
          let copySkippedCount = 0;
          let lastCopyError: string | null = null;
          for (const copyableMessage of pendingCopyMessages) {
            try {
              const targetMessageId = await copyMessage(client, job, copyableMessage, telegramAttempt, (details) => {
                execution.progress(details.sourceMessageId);
                onHeartbeat(details);
                execution.log("info", "copy_progress", details);
              });
              const copyOutcome = classifyCopyDelivery(targetMessageId);
              if (copyOutcome.outcome === "sent") {
                copiedCount += 1;
                transferRecordRepository.upsert({
                  jobId: job.id,
                  sourceMessageId: copyableMessage.id,
                  targetMessageId: copyOutcome.targetMessageId,
                  mediaGroupId: getGroupedIdKey(copyableMessage),
                  status: "sent",
                });
                resolvedFailedCount += markTerminal(copyableMessage.id);
              } else {
                copySkippedCount += 1;
                transferRecordRepository.upsert({
                  jobId: job.id,
                  sourceMessageId: copyableMessage.id,
                  mediaGroupId: getGroupedIdKey(copyableMessage),
                  status: "warn",
                  errorReason: copyOutcome.errorReason,
                });
                resolvedFailedCount += markTerminal(copyableMessage.id);
              }
            } catch (copyError) {
              if (
                copyError instanceof JobExecutionError
                || getTelegramFloodWaitInfo(copyError) !== null
                || isTransientTelegramError(copyError)
              ) {
                // Preserve already-confirmed members when control changes, FloodWait interrupts, or transient failures/timeouts occur.
                jobRepository.recordProgress(job.id, {
                  nextMessageId: messageId,
                  succeededIncrement: copiedCount,
                  failedIncrement: copyFailureCount,
                  skippedIncrement: skippedByAlbumPolicy + skippedByFilters + copySkippedCount,
                  resolvedFailedDecrement: resolvedFailedCount,
                  resetTransientErrors: copiedCount > 0,
                  localSkipsIncrement: skippedByAlbumPolicy + skippedByFilters,
                });
                throw copyError;
              }

              const copyErrorMessage = safeErrorMessage(copyError);
              const alreadyFailed = failedSourceIds.has(copyableMessage.id);
              if (!alreadyFailed) {
                copyFailureCount += 1;
                failedSourceIds.add(copyableMessage.id);
              }
              lastCopyError = copyErrorMessage;
              transferRecordRepository.upsert({
                jobId: job.id,
                sourceMessageId: copyableMessage.id,
                mediaGroupId: getGroupedIdKey(copyableMessage),
                status: "failed",
                errorReason: copyErrorMessage,
              });
            }
          }

          jobRepository.recordProgress(job.id, {
            nextMessageId,
            succeededIncrement: copiedCount,
            failedIncrement: copyFailureCount,
            skippedIncrement: skippedByAlbumPolicy + skippedByFilters + copySkippedCount,
            resolvedFailedDecrement: resolvedFailedCount,
            lastErrorCode: copyFailureCount > 0 ? "message_transfer_failed" : null,
            lastErrorMessage: lastCopyError,
          });
        }
        return false;
      } catch (error) { // no-excuse-ok: catch - Telegram RPC errors are narrowed by getTelegramFloodWaitInfo.
        if (error instanceof JobExecutionError) throw error;
        const floodWait = getTelegramFloodWaitInfo(error);
        if (floodWait !== null) {
          const errorMessage = safeErrorMessage(error);
          jobRepository.deferForFloodWait({
            jobId: job.id,
            accountId: job.account_id,
            workerId,
            waitSeconds: floodWait.seconds,
            kind: floodWait.kind,
            duringSend: floodDuringSend,
            errorMessage,
          });
          return true;
        }
        if (isTransientTelegramError(error)) {
          // Persist cursor at the interrupted message so reconnect/retry resumes cleanly without skipping it.
          jobRepository.recordProgress(job.id, { nextMessageId: messageId });
          throw error;
        }

        flushAlreadyTransferredProgress(nextMessageId);
        const errorMessage = safeErrorMessage(error);
        const alreadyFailed = failedSourceIds.has(messageId);
        if (!alreadyFailed) {
          failedSourceIds.add(messageId);
        }
        transferRecordRepository.upsert({
          jobId: job.id,
          sourceMessageId: messageId,
          status: "failed",
          errorReason: errorMessage,
        });
        jobRepository.recordProgress(job.id, {
          nextMessageId,
          failedIncrement: alreadyFailed ? 0 : 1,
          lastErrorCode: "message_transfer_failed",
          lastErrorMessage: errorMessage,
        });
        return false;
      }
    };

    if (job.selection === "search") {
      const searchQuery = job.search_query?.trim() ?? "";
      if (!searchQuery) {
        throw new Error("search_query is required when selection is search");
      }

      const messageIds = await collectSearchMessageIds({
        searchQuery,
        startMessageId: job.start_message_id,
        endMessageId: job.end_message_id,
        jobOrder: job.job_order,
        fetchMessages: async (params) => {
          const fetched = await telegramAttempt("read", () =>
            client.getMessages(job.source_channel_ref, {
              search: params.search,
              minId: params.minId,
              maxId: params.maxId,
              reverse: params.reverse,
            }),
            [], "search",
          );
          return Array.from(fetched as Iterable<MessageLike | null | undefined>).flatMap((message) =>
            message ? [message] : [],
          );
        },
      });

      jobRepository.setMessagePlan(job.id, {
        totalMessages: messageIds.length,
        nextMessageId: messageIds[0] ?? null,
      });

      const messageCache = new Map<number, MessageLike | null>();
      const populateMessageCache = (requestedIds: readonly number[], fetchedMessages: readonly MessageLike[]) => {
        const fetchedById = new Map<number, MessageLike>();
        fetchedMessages.forEach((message) => {
          if (typeof message.id === "number") {
            fetchedById.set(message.id, message);
          }
        });
        requestedIds.forEach((requestedId) => {
          messageCache.set(requestedId, fetchedById.get(requestedId) ?? null);
        });
      };

      const prefetchSearchMessages = async (startIndex: number) => {
        const uncachedIds: number[] = [];
        for (let cursor = startIndex; cursor < messageIds.length && uncachedIds.length < SEARCH_PREFETCH_WINDOW; cursor += 1) {
          const candidateId = messageIds[cursor];
          if (terminalSourceIds.has(candidateId) || messageCache.has(candidateId)) {
            continue;
          }
          uncachedIds.push(candidateId);
        }
        if (uncachedIds.length === 0) {
          return;
        }

        const fetched = await telegramAttempt("read", () =>
          client.getMessages(job.source_channel_ref, { ids: uncachedIds }),
          [], "fetch_messages",
        );
        populateMessageCache(uncachedIds, normalizeFetchedMessages(fetched));
      };

      for (let index = 0; index < messageIds.length; index += 1) {
        const messageId = messageIds[index];
        const nextMessageId = messageIds[index + 1] ?? null;
        execution.sourceMessageId = messageId;

        if (terminalSourceIds.has(messageId)) {
          messageCache.delete(messageId);
          try {
            assertActiveThrottled();
          } catch (error) {
            flushAlreadyTransferredProgress(nextMessageId);
            throw error;
          }
          pendingAlreadyTransferredCount += 1;
          if (pendingAlreadyTransferredCount >= alreadyTransferredFlushThreshold) {
            flushAlreadyTransferredProgress(nextMessageId);
          }
          continue;
        }

        try {
          assertActiveThrottled();
        } catch (error) {
          flushAlreadyTransferredProgress(nextMessageId);
          throw error;
        }
        flushAlreadyTransferredProgress(nextMessageId);

        await prefetchSearchMessages(index);
        const sourceMessage = messageCache.get(messageId) ?? null;
        messageCache.delete(messageId);
        if (!sourceMessage?.id) {
          transferRecordRepository.upsert({
            jobId: job.id,
            sourceMessageId: messageId,
            status: "skipped",
            errorReason: "Message not found",
          });
          const resolvedFailed = markTerminal(messageId);
          jobRepository.recordProgress(job.id, {
            nextMessageId,
            skippedIncrement: 1,
            resolvedFailedDecrement: resolvedFailed,
            localSkipsIncrement: 1,
          });
          continue;
        }

        const deferred = await processExistingMessage(
          sourceMessage as MessageLike & { id: number },
          nextMessageId,
          async (message) => {
            const albumMessages = await fetchAlbumMessages(client, job, message, telegramAttempt);
            albumMessages.forEach((member) => {
              if (typeof member.id === "number" && member.id !== messageId) {
                messageCache.set(member.id, member);
              }
            });
            return albumMessages;
          },
        );
        if (groupedMessagesCache.size > SEARCH_PREFETCH_WINDOW) {
          groupedMessagesCache.clear();
        }
        if (deferred) {
          return;
        }
      }
    } else {
      const ascending = job.job_order === "asc";
      const earliestNonTerminalId = transferRecordRepository.getEarliestNonTerminalSourceMessageId(job.id, job.job_order);
      const startCursor = findNextRangeCursor(job, terminalSourceIds, earliestNonTerminalId);
      let rangeCursor = startCursor.cursorId;
      if (startCursor.alreadyTerminalPrefixCount > 0) {
        jobRepository.recordProgress(job.id, { nextMessageId: rangeCursor });
      }

      // Range jobs page existing messages via GetHistory so large deleted-ID gaps cost one read
      // instead of probing every missing ID in chunks, and albums fully covered by the page avoid extra RPCs.
      const albumBoundaryMargin = job.album_strategy === "full_group" ? ALBUM_NEARBY_RADIUS : 0;
      const seenHistoryMessagesById = new Map<number, MessageLike & { id: number }>();
      let seenHistoryLowerBound: number | null = null;
      let seenHistoryUpperBound: number | null = null;
      while (rangeCursor !== null) {
        execution.sourceMessageId = rangeCursor;
        assertActiveThrottled(true);

        const isFirstAscPage = ascending && rangeCursor === job.start_message_id;
        const isFirstDescPage = !ascending && rangeCursor === job.end_message_id;
        const requestLowerBound = ascending
          ? Math.max(1, rangeCursor - (isFirstAscPage ? albumBoundaryMargin : 0))
          : Math.max(1, job.start_message_id - albumBoundaryMargin);
        const requestUpperBound = ascending
          ? job.end_message_id + albumBoundaryMargin
          : rangeCursor + (isFirstDescPage ? albumBoundaryMargin : 0);

        const fetched = await telegramAttempt("read", () =>
          client.getMessages(job.source_channel_ref, {
            minId: Math.max(0, requestLowerBound - 1),
            maxId: requestUpperBound + 1,
            limit: MESSAGE_HISTORY_PAGE_SIZE,
            reverse: ascending,
          }),
          [], "fetch_messages",
        );

        const rawPageMessages = normalizeFetchedMessages(fetched).filter(
          (candidate): candidate is MessageLike & { id: number } => typeof candidate.id === "number",
        );
        const rawInRequestWindow = rawPageMessages.filter(
          (candidate) => candidate.id >= requestLowerBound && candidate.id <= requestUpperBound,
        );
        const pageReachedEnd = rawInRequestWindow.length < MESSAGE_HISTORY_PAGE_SIZE;

        for (const candidate of rawInRequestWindow) {
          seenHistoryMessagesById.set(candidate.id, candidate);
        }

        const rawSorted = [...rawInRequestWindow].sort((left, right) =>
          ascending ? left.id - right.id : right.id - left.id,
        );
        const pageCoveredLowerBound = ascending
          ? requestLowerBound
          : pageReachedEnd
            ? requestLowerBound
            : (rawSorted[rawSorted.length - 1]?.id ?? requestLowerBound);
        const pageCoveredUpperBound = ascending
          ? pageReachedEnd
            ? requestUpperBound
            : (rawSorted[rawSorted.length - 1]?.id ?? requestUpperBound)
          : requestUpperBound;

        if (seenHistoryLowerBound === null || seenHistoryUpperBound === null) {
          seenHistoryLowerBound = pageCoveredLowerBound;
          seenHistoryUpperBound = pageCoveredUpperBound;
        } else if (
          pageCoveredLowerBound <= seenHistoryUpperBound + 1
          && pageCoveredUpperBound >= seenHistoryLowerBound - 1
        ) {
          seenHistoryLowerBound = Math.min(seenHistoryLowerBound, pageCoveredLowerBound);
          seenHistoryUpperBound = Math.max(seenHistoryUpperBound, pageCoveredUpperBound);
        } else {
          seenHistoryLowerBound = pageCoveredLowerBound;
          seenHistoryUpperBound = pageCoveredUpperBound;
        }

        const pageMessagesById = new Map<number, MessageLike & { id: number }>();
        for (const candidate of rawInRequestWindow) {
          if (candidate.id < job.start_message_id || candidate.id > job.end_message_id) {
            continue;
          }
          if (ascending && candidate.id < rangeCursor) {
            continue;
          }
          if (!ascending && candidate.id > rangeCursor) {
            continue;
          }
          pageMessagesById.set(candidate.id, candidate);
        }

        const pageMessages = [...pageMessagesById.values()].sort((left, right) =>
          ascending ? left.id - right.id : right.id - left.id,
        );

        if (pageMessages.length === 0) {
          const remainingMissingCount = ascending
            ? countGapIds(rangeCursor, job.end_message_id, terminalSourceIds)
            : countGapIds(job.start_message_id, rangeCursor, terminalSourceIds);
          if (remainingMissingCount > 0) {
            jobRepository.recordProgress(job.id, {
              nextMessageId: null,
              skippedIncrement: remainingMissingCount,
              localSkipsIncrement: remainingMissingCount,
            });
          } else {
            jobRepository.recordProgress(job.id, { nextMessageId: null });
          }
          break;
        }

        const firstIdInPage = pageMessages[0].id;
        const lastIdInPage = pageMessages[pageMessages.length - 1].id;
        const hasFullOutsideLowerMargin = albumBoundaryMargin === 0 || (seenHistoryLowerBound !== null && seenHistoryLowerBound <= Math.max(1, job.start_message_id - ALBUM_NEARBY_RADIUS));
        const hasFullOutsideUpperMargin = albumBoundaryMargin === 0 || (seenHistoryUpperBound !== null && seenHistoryUpperBound >= job.end_message_id + ALBUM_NEARBY_RADIUS);

        // Every message ID inside [pageCoveredLowerBound, pageCoveredUpperBound] not in pageMessagesById does not exist.
        for (let pageIndex = 0; pageIndex < pageMessages.length; pageIndex += 1) {
          const sourceMessage = pageMessages[pageIndex];
          if (rangeCursor !== null) {
            const gapFrom = ascending ? rangeCursor : sourceMessage.id + 1;
            const gapTo = ascending ? sourceMessage.id - 1 : rangeCursor;
            const missingGapCount = countGapIds(gapFrom, gapTo, terminalSourceIds);
            if (missingGapCount > 0) {
              jobRepository.recordProgress(job.id, {
                nextMessageId: sourceMessage.id,
                skippedIncrement: missingGapCount,
                localSkipsIncrement: missingGapCount,
              });
            }
          }

          const nextCursorAfterMessage = ascending
            ? sourceMessage.id < job.end_message_id ? sourceMessage.id + 1 : null
            : sourceMessage.id > job.start_message_id ? sourceMessage.id - 1 : null;

          const deferred = await processExistingMessage(
            sourceMessage,
            nextCursorAfterMessage,
            async (message) => {
              const cachedAlbum = resolveCachedAlbumMessages(
                job,
                message,
                seenHistoryMessagesById,
                seenHistoryLowerBound,
                seenHistoryUpperBound,
                hasFullOutsideLowerMargin,
                hasFullOutsideUpperMargin,
              );
              if (cachedAlbum) {
                return cachedAlbum;
              }
              return fetchAlbumMessages(client, job, message, telegramAttempt);
            },
          );
          if (deferred) {
            return;
          }

          rangeCursor = nextCursorAfterMessage;
        }

        // Bound memory for long ranges: retain only a trailing window needed for cross-page album resolution.
        if (seenHistoryMessagesById.size > MESSAGE_HISTORY_PAGE_SIZE * 2) {
          const keepBoundary = ascending
            ? lastIdInPage - ALBUM_NEARBY_RADIUS * 2
            : lastIdInPage + ALBUM_NEARBY_RADIUS * 2;
          for (const cachedId of seenHistoryMessagesById.keys()) {
            if (ascending ? cachedId < keepBoundary : cachedId > keepBoundary) {
              seenHistoryMessagesById.delete(cachedId);
            }
          }
          if (ascending && seenHistoryLowerBound !== null) {
            seenHistoryLowerBound = Math.max(seenHistoryLowerBound, keepBoundary);
          } else if (!ascending && seenHistoryUpperBound !== null) {
            seenHistoryUpperBound = Math.min(seenHistoryUpperBound, keepBoundary);
          }
        }
        if (groupedMessagesCache.size > MESSAGE_HISTORY_PAGE_SIZE * 2) {
          groupedMessagesCache.clear();
        }

        if (pageReachedEnd) {
          if (rangeCursor !== null) {
            const trailingMissingCount = ascending
              ? countGapIds(rangeCursor, job.end_message_id, terminalSourceIds)
              : countGapIds(job.start_message_id, rangeCursor, terminalSourceIds);
            if (trailingMissingCount > 0) {
              jobRepository.recordProgress(job.id, {
                nextMessageId: null,
                skippedIncrement: trailingMissingCount,
                localSkipsIncrement: trailingMissingCount,
              });
            }
          }
          rangeCursor = null;
        } else if (rangeCursor !== null) {
          while (rangeCursor !== null && terminalSourceIds.has(rangeCursor)) {
            rangeCursor = ascending
              ? rangeCursor < job.end_message_id ? rangeCursor + 1 : null
              : rangeCursor > job.start_message_id ? rangeCursor - 1 : null;
          }
        }
        // Guard against any non-progressing mock/server response repeating the same boundary ID.
        if (rangeCursor !== null && ((ascending && rangeCursor <= firstIdInPage) || (!ascending && rangeCursor >= firstIdInPage))) {
          rangeCursor = ascending
            ? lastIdInPage < job.end_message_id ? lastIdInPage + 1 : null
            : lastIdInPage > job.start_message_id ? lastIdInPage - 1 : null;
        }
      }
    }

    flushAlreadyTransferredProgress(null);
    const latestJob = jobRepository.getById(job.id);
    if (!latestJob) {
      throw new Error("Job no longer exists");
    }

    execution.assertActive();
    const finalStatus = resolveSyncJobFinalStatus(latestJob.failed_messages);

    jobRepository.setStatus(job.id, finalStatus, {
      worker_id: workerId,
      next_message_id: null,
      finished_at: nowIso(),
    });
  } catch (error) {
    // Setup/search can also encounter FloodWait, before entering the message loop.
    const floodWait = getTelegramFloodWaitInfo(error);
    if (floodWait !== null) {
      jobRepository.deferForFloodWait({
        jobId: job.id, accountId: job.account_id, workerId,
        duringSend: floodDuringSend,
        waitSeconds: floodWait.seconds, kind: floodWait.kind, errorMessage: safeErrorMessage(error),
      });
      return;
    }
    if (error instanceof JobExecutionError && error.code === "control_changed") {
      const current = jobRepository.getById(job.id);
      if (current?.status === "running" && current.worker_id === workerId && current.cancel_requested_at) {
        jobRepository.setStatus(job.id, "cancelled", { finished_at: nowIso() });
      }
      execution.log("info", "job_control_observed", { status: current?.status ?? "missing" });
      return;
    }
    if (shouldAutoContinueJobError(error)) {
      const errorMessage = safeErrorMessage(error);
      jobRepository.deferForTransientError({
        jobId: job.id,
        workerId,
        errorMessage,
      });
      if (error instanceof JobExecutionError && error.code === "operation_timeout") {
        // Re-throw timeout so the Worker process can exit cleanly and release any stuck GramJS sockets.
        throw error;
      }
      return;
    }
    throw error;
  } finally {
    try {
      await execution.run("disconnect", () => disposeTelegramClient(client), { timeoutMs: 10_000, checkControl: false });
    } catch (disconnectError) {
      // Continuing would risk a second execution while the old Telegram connection is still alive.
      // Defer if the job is still running (e.g. cleanup failed right after completion/error) before exiting Worker.
      execution.log("warn", "disconnect_cleanup_failed", { ...systemErrorFields(disconnectError) });
      jobRepository.deferForTransientError({
        jobId: job.id,
        workerId,
        errorMessage: "Telegram disconnect timed out; restarting worker to continue",
      });
      throw new WorkerCleanupError();
    }
  }
}

export class WorkerCleanupError extends Error {
  constructor() {
    super("Telegram cleanup failed; Worker must stop before processing another job");
  }
}
