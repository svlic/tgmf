import { beforeEach, describe, expect, it, vi } from "vitest";

const { assertCsrfMock, refreshDialogsMock } = vi.hoisted(() => ({
  assertCsrfMock: vi.fn(async () => undefined),
  refreshDialogsMock: vi.fn(),
}));

vi.mock("@/lib/csrf", () => ({
  assertCsrf: assertCsrfMock,
}));

vi.mock("@/lib/telegram/service", () => ({
  refreshDialogs: refreshDialogsMock,
}));

vi.mock("next/navigation", () => ({
  unstable_rethrow: vi.fn(),
}));

async function loadModules() {
  vi.resetModules();
  process.env.DATABASE_URL = ":memory:";
  process.env.APP_ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef";

  const repositories = await import("@/lib/db/repositories");
  const route = await import("./route");
  return { repositories, route };
}

type DialogsRouteHandler = (
  request: Request,
  context: { params: Promise<{ accountId: string }> },
) => Promise<Response>;

async function callRoute(handler: DialogsRouteHandler, accountId: string) {
  const response = await handler(new Request("http://localhost/api/accounts/account/dialogs"), {
    params: Promise.resolve({ accountId }),
  });
  return { status: response.status, body: await response.json() };
}

describe("account dialogs API route", () => {
  beforeEach(() => {
    assertCsrfMock.mockReset();
    assertCsrfMock.mockResolvedValue(undefined);
    refreshDialogsMock.mockReset();
  });

  it("returns refreshed dialogs from GET without CSRF and from POST after CSRF", async () => {
    const { repositories, route } = await loadModules();
    const account = repositories.accountRepository.create({
      label: "Route Test",
      phoneNumber: "+15550009999",
    })!;
    const dialogs = [{
      id: "dlg_1",
      account_id: account.id,
      peer_id: "123",
      title: "Target channel",
      username: "target",
      entity_type: "channel",
      is_public: 1,
      raw_json: "{\"id\":\"123\"}",
      fetched_at: "2026-01-01T00:00:00.000Z",
    }];
    refreshDialogsMock.mockResolvedValue(dialogs);

    const getResult = await callRoute(route.GET, account.id);
    expect(getResult).toEqual({
      status: 200,
      body: { ok: true, data: { dialogs } },
    });
    expect(refreshDialogsMock).toHaveBeenCalledWith(account.id);
    expect(assertCsrfMock).not.toHaveBeenCalled();

    refreshDialogsMock.mockClear();
    const postResult = await callRoute(route.POST, account.id);
    expect(postResult).toEqual({
      status: 200,
      body: { ok: true, data: { dialogs } },
    });
    expect(assertCsrfMock).toHaveBeenCalledTimes(1);
    expect(refreshDialogsMock).toHaveBeenCalledWith(account.id);
  });

  it("returns 404 for missing accounts in both methods", async () => {
    const { route } = await loadModules();

    expect(await callRoute(route.GET, "acct_missing")).toEqual({
      status: 404,
      body: { ok: false, error: "Account not found" },
    });
    expect(await callRoute(route.POST, "acct_missing")).toEqual({
      status: 404,
      body: { ok: false, error: "Account not found" },
    });
    expect(refreshDialogsMock).not.toHaveBeenCalled();
  });

  it("preserves method-specific fallback errors for non-Error refresh failures", async () => {
    const { repositories, route } = await loadModules();
    const account = repositories.accountRepository.create({
      label: "Route Test",
      phoneNumber: "+15550009999",
    })!;
    refreshDialogsMock.mockRejectedValue("telegram exploded");

    expect(await callRoute(route.GET, account.id)).toEqual({
      status: 400,
      body: { ok: false, error: "Failed to load dialogs" },
    });
    expect(await callRoute(route.POST, account.id)).toEqual({
      status: 400,
      body: { ok: false, error: "Failed to refresh dialogs" },
    });
  });

  it("returns Error messages from refresh failures and CSRF failures", async () => {
    const { repositories, route } = await loadModules();
    const account = repositories.accountRepository.create({
      label: "Route Test",
      phoneNumber: "+15550009999",
    })!;
    refreshDialogsMock.mockRejectedValueOnce(new Error("Telegram disconnected"));

    expect(await callRoute(route.GET, account.id)).toEqual({
      status: 400,
      body: { ok: false, error: "Telegram disconnected" },
    });

    assertCsrfMock.mockRejectedValueOnce(new Error("Invalid CSRF token"));
    expect(await callRoute(route.POST, account.id)).toEqual({
      status: 400,
      body: { ok: false, error: "Invalid CSRF token" },
    });
  });
});
