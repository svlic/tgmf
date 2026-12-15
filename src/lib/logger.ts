import { formatLogTime } from "@/lib/display-time";
import { errorChain, readErrorNumber, readErrorString } from "@/lib/telegram/error-fields";
import { getTelegramFloodWaitInfo } from "@/lib/telegram/flood-wait";

type LogFields = Record<string, string | number | boolean | readonly (number | null)[] | null | undefined>;

// Callers supply diagnostic metadata only, never raw errors, credentials or message content.
export function systemLog(level: "info" | "warn" | "error", event: string, fields: LogFields = {}) {
  console[level](JSON.stringify({ timestamp: formatLogTime(), level, event, ...fields }));
}

export function systemErrorFields(error: unknown) {
  const wait = getTelegramFloodWaitInfo(error);
  let errorName = "UnknownError";
  let errorCode: string | undefined;
  let rpcCode: number | null = null;
  let rpcMethod: string | undefined;
  for (const cause of errorChain(error)) {
    const name = readErrorString(cause, "name");
    if (/^(?:Error|[A-Za-z]{1,60}Error)$/.test(name)) errorName = name;
    const code = readErrorString(cause, "code");
    const message = readErrorString(cause, "message");
    const symbol = readErrorString(cause, "errorMessage");
    rpcCode ??= readErrorNumber(cause, "code") ?? readErrorNumber(cause, "errorCode");
    rpcMethod ??= /\(caused by ([a-z]+\.[A-Z][A-Za-z0-9]{1,64}|[A-Z][A-Za-z0-9]{1,64}Request)\)$/.exec(message)?.[1];
    errorCode ??= [code, symbol].find(value => /^(?:[A-Z][A-Z0-9_]{1,79}|control_changed|operation_timeout)$/.test(value));
    errorCode ??= /\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|TIMEOUT|RPC_CALL_FAIL|AUTH_KEY_UNREGISTERED|SESSION_REVOKED|CHAT_WRITE_FORBIDDEN|CHANNEL_PRIVATE)\b/.exec(message)?.[1];
  }
  return {
    errorName, errorCode, rpcCode: rpcCode ?? undefined, rpcMethod,
    kind: wait?.kind, waitSeconds: wait?.seconds,
  };
}
