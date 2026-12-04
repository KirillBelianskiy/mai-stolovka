import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import { WalletTopup } from "@/components/wallet-topup";

vi.mock("@/components/auth-provider", () => ({
  useAuth: () => ({ withAccount: (_: string, task: (token: string) => unknown) => task("token") }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("opening or cancelling Telegram cannot credit the wallet", async () => {
  const id = crypto.randomUUID();
  const accountId = crypto.randomUUID();
  const invoice = {
    id, amount: 30000, currency: "RUB", provider: "PAYMASTER_TEST",
    status: "PENDING", created_at: "2026-12-03T15:00:00Z", invoice_url: "https://t.me/$test",
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(client, "invalidateQueries");
  let callback: ((result: string) => void) | undefined;
  vi.stubGlobal("Telegram", { WebApp: { openInvoice: vi.fn((_, cb) => { callback = cb; }) } });
  let serverPaid = false;
  vi.stubGlobal("fetch", vi.fn(async (url, opts) => {
    if (opts.method === "POST") return Response.json(invoice);
    if (String(url).includes(id)) return Response.json({ ...invoice, status: serverPaid ? "PAID" : "PENDING" });
    return Response.json([]);
  }));
  render(<QueryClientProvider client={client}><WalletTopup accountId={accountId} active disabled={false} /></QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Пополнить" }));
  const pay = screen.getByRole("button", { name: /^Открыть счёт ·/ });
  fireEvent.click(pay);
  await waitFor(() => expect(callback).toBeDefined());
  act(() => callback?.("cancelled"));
  expect(await screen.findByText("Форма оплаты закрыта.")).toBeTruthy();
  expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["own-orders", accountId, "wallet"] });

  callback = undefined;
  fireEvent.click(pay);
  await waitFor(() => expect(callback).toBeDefined());
  act(() => callback?.("paid"));
  expect(await screen.findByText("Ждём подтверждения платежа от сервера.")).toBeTruthy();
  expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["own-orders", accountId, "wallet"] });

  const check = screen.getByRole<HTMLButtonElement>("button", { name: "Проверить подтверждение" });
  await waitFor(() => expect(check.disabled).toBe(false));
  serverPaid = true;
  fireEvent.click(check);
  expect(await screen.findByText("Тестовый платёж подтверждён. Демобаланс обновлён.")).toBeTruthy();
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ["own-orders", accountId, "wallet"] });
});

test("shows a Telegram outage and retries the same unfinished invoice from history", async () => {
  const id = crypto.randomUUID();
  const accountId = crypto.randomUUID();
  const pending = {
    id, amount: 30000, currency: "RUB", provider: "PAYMASTER_TEST",
    status: "PENDING", invoice_state: "UNISSUED", created_at: "2026-12-03T15:00:00Z",
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let opened = false;
  vi.stubGlobal("Telegram", { WebApp: { openInvoice: vi.fn((_, close) => {
    opened = true;
    close("cancelled");
  }) } });
  const postPaths: string[] = [];
  let created = false;
  vi.stubGlobal("fetch", vi.fn(async (url, opts) => {
    if (opts.method !== "POST") return Response.json(created ? [pending] : []);
    postPaths.push(String(url));
    if (String(url).endsWith("/invoice"))
      return Response.json({ ...pending, invoice_state: "OPEN", invoice_url: "https://t.me/$retry" });
    created = true;
    return Response.json({ detail: { code: "TELEGRAM_INVOICE_UNREACHABLE" } }, { status: 503 });
  }));
  render(<QueryClientProvider client={client}>
    <WalletTopup accountId={accountId} active disabled={false} />
  </QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Пополнить" }));
  expect(screen.getByRole("textbox", { name: "Сумма пополнения" })).toBeTruthy();
  expect(await screen.findByText("Пополнений пока нет.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /^Открыть счёт ·/ }));
  expect((await screen.findByRole("alert")).textContent).toContain("не может связаться с Telegram");
  fireEvent.click(await screen.findByRole("button", { name: "Повторить выпуск счёта" }));
  expect(await screen.findByText("Форма оплаты закрыта.")).toBeTruthy();
  expect(opened).toBe(true);
  expect(postPaths).toEqual(["/api/v1/orders/wallet/topups", `/api/v1/orders/wallet/topups/${id}/invoice`]);
});
