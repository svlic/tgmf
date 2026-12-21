import { assertCsrf } from "@/lib/csrf";
import { accountRepository } from "@/lib/db/repositories";
import { fail, ok } from "@/lib/http";
import { unstable_rethrow as rethrowNextError } from "next/navigation";
import { refreshDialogs } from "@/lib/telegram/service";

type DialogsRequestConfig = {
  requiresCsrf: boolean;
  fallbackError: string;
};

function createDialogsHandler(config: DialogsRequestConfig) {
  return async (_request: Request, context: { params: Promise<{ accountId: string }> }) => {
    try {
      if (config.requiresCsrf) {
        await assertCsrf();
      }
      const { accountId } = await context.params;
      const account = accountRepository.getById(accountId);
      if (!account) {
        return fail("Account not found", 404);
      }

      const dialogs = await refreshDialogs(accountId);
      return ok({ dialogs });
    } catch (error) {
      rethrowNextError(error);
      return fail(error instanceof Error ? error.message : config.fallbackError, 400);
    }
  };
}

export const GET = createDialogsHandler({
  requiresCsrf: false,
  fallbackError: "Failed to load dialogs",
});

export const POST = createDialogsHandler({
  requiresCsrf: true,
  fallbackError: "Failed to refresh dialogs",
});
