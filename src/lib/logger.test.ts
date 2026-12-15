import { expect, it } from "vitest";
import { systemErrorFields } from "@/lib/logger";

it("keeps numeric and symbolic RPC codes without logging the request or exception text", () => {
  const cause = {
    name: "ForbiddenError", code: 403, errorMessage: "CHAT_WRITE_FORBIDDEN",
    message: "private text (caused by messages.ForwardMessages)", request: { session: "private session" },
  };
  const fields = systemErrorFields(new Error("private wrapper", { cause }));
  expect(JSON.parse(JSON.stringify(fields))).toEqual({
    errorName: "ForbiddenError", rpcCode: 403, errorCode: "CHAT_WRITE_FORBIDDEN", rpcMethod: "messages.ForwardMessages",
  });
});

it("extracts known network errors without printing addresses or untrusted names", () => {
  const fields = systemErrorFields({ name: "private value", message: "read ECONNRESET 192.0.2.1" });
  expect(JSON.parse(JSON.stringify(fields))).toEqual({ errorName: "UnknownError", errorCode: "ECONNRESET" });
});
