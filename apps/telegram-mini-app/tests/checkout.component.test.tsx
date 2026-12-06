import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useState } from "react";
import { NewCardSheet } from "@/components/card-checkout";
import { CheckoutPanel, OrderPanel } from "@/components/order-workspace";
import type { MenuItem } from "@/lib/menu";
import type { DirectCheckout } from "@/lib/orders";
import {
  JOURNAL_KEY,
  createIntent,
  persistIntent,
  readIntent,
} from "@/lib/checkout";

const state = vi.hoisted(() => ({
  userId: "00000000-0000-4000-8000-000000000001",
}));
vi.mock("@/components/auth-provider", () => ({
  useAuth: () => ({
    status: "authenticated",
    credentials: { user: { id: state.userId, role: "CLIENT" } },
    busy: false,
    withAccount: async (
      id: string,
      operation: (token: string) => Promise<unknown>,
    ) => {
      if (id !== state.userId) throw new Error("Account changed");
      return operation(id);
    },
  }),
}));
const accountA = "00000000-0000-4000-8000-000000000001",
  accountB = "00000000-0000-4000-8000-000000000002",
  dish = "10000000-0000-4000-8000-000000000001",
  slot = "20000000-0000-4000-8000-000000000001";
let client: QueryClient,
  mode: string,
  postCalls: { key: string; body: string }[],
  orders: Record<string, Record<string, unknown>>,
  original: Map<string, Record<string, unknown>>,
  walletBalance: number,
  walletEnabled: boolean,
  methodsFail: boolean,
  direct: boolean,
  directState: DirectCheckout["state"],
  directId: string,
  directKey: string | null,
  cards: { id: string; last4: string; scheme: string | null }[],
  hold: ((value: Response) => void) | undefined;
const complete = vi.fn();
function fixture(body: Record<string, unknown>, owner = state.userId) {
  return {
    id: crypto.randomUUID(),
    user_id: owner,
    order_number: "MAI-000001",
    slot_id: body.slot_id ?? null,
    ...(body.start_time ? {
      fulfillment_type: body.fulfillment_type, start_time: body.start_time,
      end_time: body.duration_minutes ? new Date(Date.parse(String(body.start_time)) + Number(body.duration_minutes) * 60000).toISOString() : null,
    } : {}),
    slot_start_time: "2099-11-04T09:00:00Z",
    slot_end_time: "2099-11-04T09:30:00Z",
    status: "PENDING",
    version: 1,
    total_amount: body.expected_total_amount,
    created_at: "2026-11-04T09:00:00Z",
    updated_at: "2026-11-04T09:00:00Z",
    items: [
      {
        id: crypto.randomUUID(),
        menu_item_id: dish,
        quantity: 1,
        price_at_moment: body.expected_total_amount,
        name_at_moment: "Суп",
      },
    ],
  };
}
function Harness({ menu = [] }: { menu?: MenuItem[] }) {
  const [cart, setCart] = useState(menu.length
    ? menu.map((item, index) => ({ id: item.id, quantity: index + 1 }))
    : [{ id: dish, quantity: 1 }]);
  const [order, setOrder] = useState<{ id: string; accepted: boolean } | null>(null);
  return (
    <QueryClientProvider client={client}>
      <div hidden={Boolean(order)}><CheckoutPanel
        active={!order}
        items={menu}
        onBack={() => {}}
        onHistory={() => {}}
        onMenu={() => {}}
        onOrder={(id, accepted) => setOrder({ id, accepted })}
        onJournal={() => {}}
        cart={cart}
        total={menu.length ? cart.reduce((sum, line, index) => sum + line.quantity * menu[index].price, 0)
          : cart.length ? 14500 : 0}
        onComplete={(intent) => {
          complete(intent);
          setCart([]);
        }}
      /></div>
      {order && <OrderPanel accountId={state.userId} {...order} onBack={() => {}} onMenu={() => {}} />}
    </QueryClientProvider>
  );
}
beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2099-11-04T08:00:00Z"));
  sessionStorage.clear();
  state.userId = accountA;
  mode = "normal";
  walletBalance = 100000;
  walletEnabled = false;
  methodsFail = false;
  direct = false;
  directState = "pending";
  directId = slot;
  directKey = null;
  cards = [];
  orders = {};
  original = new Map();
  postCalls = [];
  hold = undefined;
  complete.mockReset();
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, options: RequestInit = {}) => {
      const method = options.method ?? "GET",
        token = (
          options.headers as Record<string, string>
        ).Authorization.replace("Bearer ", "");
      if (path === "/api/v1/orders/checkout/methods")
        return methodsFail ? Response.json({}, { status: 503 }) : Response.json({ enabled: direct, cards });
      if (path.startsWith("/api/v1/orders/checkout/methods/") && method === "DELETE") {
        cards = cards.filter((card) => card.id !== path.split("/").at(-1));
        return new Response(null, { status: 204 });
      }
      const result = () => ({
        id: directId, state: directState, amount: 14500,
        expires_at: "2099-11-04T08:05:00Z", confirmation_token: null,
        order_id: directState === "paid" ? accountB : null,
      });
      if (path === "/api/v1/orders/checkout/active")
        return Response.json(directKey && directState === "pending" ? result() : null);
      if (path.startsWith("/api/v1/orders/checkout/request/"))
        return Response.json(directKey === path.split("/").at(-1) ? result() : null);
      if (path === "/api/v1/orders/checkout" && method === "POST") {
        const key = (options.headers as Record<string, string>)["Idempotency-Key"];
        if (directKey !== key) {
          directId = crypto.randomUUID();
          directState = "pending";
        }
        directKey = key;
        postCalls.push({ key: directKey, body: String(options.body) });
        orders[accountB] = { ...fixture(JSON.parse(String(options.body)).order, token), id: accountB, payment_status: "PAID" };
        return Response.json(result(), { status: 201 });
      }
      if (path === "/api/v1/orders/checkout/" + directId) return Response.json(result());
      if (path.startsWith("/api/v1/orders/availability?")) {
        const q = new URL(path, "http://localhost").searchParams;
        const date = q.get("date")!, type = q.get("fulfillment_type")!;
        const requested = q.get("time");
        const unavailable = mode === "full" && postCalls.length > 0 && requested === "12:00";
        const start = date + "T" + (unavailable ? "12:01" : requested ?? "12:00") + ":00+03:00";
        const duration = type === "DINE_IN" ? Number(q.get("duration_minutes") ?? 30) : null;
        const option = { start_time: start, end_time: duration ? new Date(Date.parse(start) + duration * 60000).toISOString() : null,
          duration_minutes: duration, duration_options: duration ? [15, 30, 45] : [] };
        return Response.json({ date, fulfillment_type: type, selection: requested && !unavailable ? option : null, alternatives: [option] });
      }
      if (path === "/api/v1/orders/" && method === "POST") {
        const key = (options.headers as Record<string, string>)[
            "Idempotency-Key"
          ],
          body = String(options.body);
        postCalls.push({ key, body });
        if (mode === "price" || mode === "recovery-price")
          return Response.json(
            {
              detail: {
                code: "PRICE_CHANGED",
                message: "Confirm",
                total_amount: 15500,
              },
            },
            { status: 409 },
          );
        if (mode === "full") return Response.json({ detail: { code: "BOOKING_UNAVAILABLE" } }, { status: 409 });
        if (mode === "insufficient") return Response.json({ detail: { code: "INSUFFICIENT_FUNDS" } }, { status: 409 });
        let order = original.get(key);
        if (!order) {
          order = { ...fixture(JSON.parse(body), token), payment_status: walletEnabled ? "DEMO_PAID" : "NOT_REQUIRED" };
          if (walletEnabled) walletBalance -= Number(order.total_amount);
          original.set(key, structuredClone(order));
          orders[String(order.id)] = order;
        }
        if (mode === "held")
          return new Promise<Response>((resolve) => {
            hold = resolve;
          });
        if (mode === "lost") {
          mode = "normal";
          throw new TypeError("Lost ACK after commit");
        }
        return Response.json(order, { status: 201 });
      }
      if (path.includes("/cancel")) {
        const id = path.split("/").at(-2)!,
          order = orders[id];
        if (mode === "version-conflict") {
          orders[id] = { ...order, status: "PREPARING", version: 2 };
          return Response.json(
            { detail: { code: "VERSION_CONFLICT", message: "Refresh" } },
            { status: 409 },
          );
        }
        if (order.payment_status === "DEMO_PAID") walletBalance += Number(order.total_amount);
        orders[id] = { ...order, status: "CANCELLED", version: 2, payment_status: order.payment_status === "DEMO_PAID" ? "DEMO_REFUNDED" : order.payment_status };
        return Response.json(orders[id]);
      }
      if (path.includes("?limit=10")) {
        const items = Object.values(orders).filter((o) => o.user_id === token);
        return Response.json({
          items,
          total: items.length,
          limit: 10,
          offset: 0,
        });
      }
      const id = path.split("/").at(-1)!;
      return orders[id]
        ? Response.json(orders[id])
        : Response.json({ detail: "Not found" }, { status: 404 });
    }),
  );
});
afterEach(() => {
  cleanup();
  client.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
async function selectSlot() {
  await userEvent.click(await screen.findByRole("button", { name: "12:00" }));
  await screen.findByText("В зале · 12:00–12:45 МСК");
}
async function submit() {
  await selectSlot();
  await userEvent.click(
    screen.getByRole("button", { name: /Подтвердить · 145/ }),
  );
}

test("checkout lists each dish and shows the order total once in the payment footer", async () => {
  direct = true;
  const category_id = "20000000-0000-4000-8000-000000000001";
  render(<Harness menu={[
    { id: dish, category_id, name: "Суп", price: 14500, description: null, is_available: true, image_url: null },
    { id: "10000000-0000-4000-8000-000000000002", category_id, name: "Компот", price: 4500, description: null, is_available: true, image_url: null },
  ]} />);
  const soup = (await screen.findByRole("heading", { name: "Суп" })).closest("li")!;
  const compote = screen.getByRole("heading", { name: "Компот" }).closest("li")!;
  expect(within(soup).getByText("1 порция × 145 ₽")).toBeTruthy();
  expect(within(compote).getByText("2 порции × 45 ₽")).toBeTruthy();
  await screen.findByRole("button", { name: "Способ оплаты" });
  expect(screen.getByText("235 ₽").closest(".card-payment-footer")).toBeTruthy();
});

test("unknown ACK survives remount and resolves the original intent with current REST state", async () => {
  mode = "lost";
  const first = render(<Harness />);
  await submit();
  await screen.findByRole("button", { name: "Восстановить исходный заказ" });
  const saved = sessionStorage.getItem(JOURNAL_KEY);
  expect(saved).not.toBeNull();
  const row = Object.values(orders)[0];
  orders[String(row.id)] = { ...row, status: "PREPARING", version: 2 };
  first.unmount();
  render(<Harness />);
  await userEvent.click(
    await screen.findByRole("button", { name: "Восстановить исходный заказ" }),
  );
  await waitFor(() => expect(sessionStorage.getItem(JOURNAL_KEY)).toBeNull());
  expect(postCalls).toHaveLength(2);
  expect(postCalls[0]).toEqual(postCalls[1]);
  expect(complete).toHaveBeenCalledTimes(1);
  expect(
    (await screen.findByRole("article", { name: "Талон заказа" })).textContent,
  ).toContain("Готовится");
  expect(screen.queryByRole("button", { name: "Отменить заказ" })).toBeNull();
});
test("fresh changed-price rejection needs a separate explicit confirmation and fresh key", async () => {
  mode = "price";
  render(<Harness />);
  await submit();
  await screen.findByRole("button", { name: /Подтвердить новую сумму · 155/ });
  expect(postCalls).toHaveLength(1);
  expect(readIntent(sessionStorage)).toBeNull();
  mode = "normal";
  await userEvent.dblClick(
    screen.getByRole("button", { name: /Подтвердить новую сумму · 155/ }),
  );
  await waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
  expect(postCalls).toHaveLength(2);
  expect(postCalls[0].key).not.toBe(postCalls[1].key);
  expect(JSON.parse(postCalls[1].body).expected_total_amount).toBe(15500);
});
test("a price rejection during uncertain recovery never permits silently replacing the old body", async () => {
  persistIntent(
    sessionStorage,
    createIntent(accountA, [{ id: dish, quantity: 1 }], slot, 14500),
  );
  const raw = sessionStorage.getItem(JOURNAL_KEY);
  mode = "recovery-price";
  render(<Harness />);
  await userEvent.click(
    await screen.findByRole("button", { name: "Восстановить исходный заказ" }),
  );
  await waitFor(() => expect(postCalls).toHaveLength(1));
  expect(sessionStorage.getItem(JOURNAL_KEY)).toBe(raw);
  expect(
    screen.queryByRole("button", { name: /Подтвердить новую сумму/ }),
  ).toBeNull();
});
test("foreign account sees no old request amount or retry and late success cannot clear it", async () => {
  mode = "held";
  const view = render(<Harness />);
  await submit();
  await waitFor(() => expect(hold).toBeDefined());
  const raw = sessionStorage.getItem(JOURNAL_KEY);
  state.userId = accountB;
  view.rerender(<Harness />);
  await screen.findByText("Есть запрос другого аккаунта");
  expect(
    screen.queryByRole("button", { name: "Восстановить исходный заказ" }),
  ).toBeNull();
  await act(async () =>
    hold!(Response.json(Object.values(orders)[0], { status: 201 })),
  );
  expect(sessionStorage.getItem(JOURNAL_KEY)).toBe(raw);
  expect(complete).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: /MAI-000001/ })).toBeNull();
});
test("clearing a corrupted intent requires a visible loss warning and an explicit second action", async () => {
  sessionStorage.setItem(JOURNAL_KEY, "broken");
  render(<Harness />);
  await userEvent.click(
    await screen.findByRole("button", {
      name: "Очистить данные с предупреждением",
    }),
  );
  const warning = await screen.findByRole("alertdialog", {
    name: "Предупреждение об очистке запроса",
  });
  expect(warning.textContent).toContain("может создать ещё один заказ");
  expect(sessionStorage.getItem(JOURNAL_KEY)).toBe("broken");
  await userEvent.click(
    screen.getByRole("button", { name: "Вернуться к запросу" }),
  );
  expect(sessionStorage.getItem(JOURNAL_KEY)).toBe("broken");
  await userEvent.click(
    screen.getByRole("button", { name: "Очистить данные с предупреждением" }),
  );
  await userEvent.click(
    screen.getByRole("button", { name: "Удалить ключ восстановления" }),
  );
  expect(sessionStorage.getItem(JOURNAL_KEY)).toBeNull();
  expect(postCalls).toHaveLength(0);
});
test("unwritable storage blocks POST before any request is sent", async () => {
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("Quota");
  });
  render(<Harness />);
  await submit();
  await screen.findByText(/Заказ не отправлен/);
  expect(postCalls).toHaveLength(0);
});
test("cancellation needs inline confirmation; version conflict refreshes to preparing", async () => {
  render(<Harness />);
  await submit();
  await waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
  await screen.findByRole("article", { name: "Талон заказа" });
  mode = "version-conflict";
  await userEvent.click(screen.getByRole("button", { name: "Отменить заказ" }));
  expect(orders[Object.keys(orders)[0]].status).toBe("PENDING");
  await userEvent.click(
    await screen.findByRole("button", { name: "Оставить заказ" }),
  );
  expect(orders[Object.keys(orders)[0]].status).toBe("PENDING");
  await userEvent.click(screen.getByRole("button", { name: "Отменить заказ" }));
  await userEvent.click(
    within(screen.getByRole("alertdialog")).getByRole("button", { name: "Отменить заказ" }),
  );
  await waitFor(() =>
    expect(orders[Object.keys(orders)[0]].status).toBe("PREPARING"),
  );
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Отменить заказ" })).toBeNull(),
  );
  expect(
    screen.getByRole("article", { name: "Талон заказа" }).textContent,
  ).toContain("Готовится");
});

test("known created order remains visible when local journal cleanup fails", async () => {
  vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
    throw new Error("Storage unavailable");
  });
  render(<Harness />);
  await submit();
  await screen.findByText(
    /Заказ подтверждён, но ключ восстановления не удалось удалить/,
  );
  expect(postCalls).toHaveLength(1);
  expect(complete).not.toHaveBeenCalled();
  expect(readIntent(sessionStorage)).not.toBeNull();
  await screen.findByRole("article", { name: "Талон заказа" });
  expect(screen.queryByRole("button", { name: /Подтвердить ·/ })).toBeNull();
});


test("demo funds and refund evidence follow server responses, not a local success counter", async () => {
  walletEnabled = true;
  render(<Harness />);
  expect(screen.queryByRole("region", { name: "Демонстрационный баланс" })).toBeNull();
  await submit();
  await waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
  await screen.findAllByText("Оплачено демосредствами");
  expect(walletBalance).toBe(85500);
  await userEvent.click(screen.getByRole("button", { name: "Отменить заказ" }));
  await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Отменить заказ" }));
  await screen.findAllByText("Демосредства возвращены");
  expect(walletBalance).toBe(100000);
  expect(screen.queryByRole("button", { name: "Отменить заказ" })).toBeNull();
});
test("payment-method outage blocks new checkout and explicit refresh recovers", async () => {
  methodsFail = true;
  render(<Harness />);
  await selectSlot();
  await screen.findByText(/Не удалось загрузить способы оплаты/);
  expect((screen.getByRole("button", { name: /Подтвердить · 145/ }) as HTMLButtonElement).disabled).toBe(true);
  expect(postCalls).toHaveLength(0);
  methodsFail = false;
  await userEvent.click(screen.getByRole("button", { name: "Повторить" }));
  await waitFor(() => expect((screen.getByRole("button", { name: /Подтвердить · 145/ }) as HTMLButtonElement).disabled).toBe(false));
});
test("insufficient funds never fabricate payment and refresh never automatically retries checkout", async () => {
  walletEnabled = true;
  mode = "insufficient";
  render(<Harness />);
  await submit();
  await screen.findByText(/Оплата недоступна в текущем режиме/);
  expect(complete).not.toHaveBeenCalled();
  expect(readIntent(sessionStorage)).toBeNull();
  expect(postCalls).toHaveLength(1);
  expect(screen.queryByText("Оплачено демосредствами")).toBeNull();
});
test("unknown paid ACK keeps the original key even when payment-method discovery becomes unavailable", async () => {
  walletEnabled = true;
  mode = "lost";
  render(<Harness />);
  await submit();
  await screen.findByRole("button", { name: "Восстановить исходный заказ" });
  methodsFail = true;
  await act(async () => { await client.invalidateQueries({ queryKey: ["own-orders", accountA, "payment-methods"] }); });
  await screen.findByText(/Не удалось загрузить способы оплаты/);
  await userEvent.click(screen.getByRole("button", { name: "Восстановить исходный заказ" }));
  await waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
  expect(postCalls).toHaveLength(2);
  expect(postCalls[0]).toEqual(postCalls[1]);
  expect(walletBalance).toBe(85500);
  await screen.findAllByText("Оплачено демосредствами");
});

test("checkout conflict refreshes the same minute and offers the nearest available start", async () => {
  mode = "full";
  render(<Harness />);
  await submit();
  await screen.findByText("Это время больше недоступно. Выберите ближайшее свободное время.");
  expect(complete).not.toHaveBeenCalled();
  expect(readIntent(sessionStorage)).toBeNull();
  expect(postCalls).toHaveLength(1);
  mode = "normal";
  await userEvent.click(await screen.findByRole("button", { name: "12:01" }));
  await screen.findByText("В зале · 12:01–12:46 МСК");
  await userEvent.click(screen.getByRole("button", { name: /Подтвердить · 145/ }));
  await waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
  expect(postCalls[1].key).not.toBe(postCalls[0].key);
});
test("today's pickup accepts a custom duration up to the available maximum", async () => {
  render(<Harness />);
  await selectSlot();
  expect(screen.queryByLabelText("Дата")).toBeNull();
  fireEvent.change(screen.getByLabelText("Во сколько придёте?"), { target: { value: "12:17" } });
  await screen.findByText("В зале · 12:17–13:02 МСК");
  expect(screen.getByText("В зале можно провести до 45 мин.")).toBeTruthy();
  const stay = screen.getByRole("spinbutton", { name: "Время в зале, мин" });
  fireEvent.change(stay, { target: { value: "46" } });
  expect(screen.getByText("Укажите целое число от 1 до 45 мин.")).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: /Подтвердить · 145/ }).disabled).toBe(true);
  fireEvent.change(stay, { target: { value: "27" } });
  await screen.findByText("В зале · 12:17–12:44 МСК");
  await userEvent.click(screen.getByRole("button", { name: /Подтвердить · 145/ }));
  const ticket = await screen.findByRole("article", { name: "Талон заказа" });
  await within(ticket).findByText("В зале · Время визита");
  expect(within(ticket).getByText("12:17–12:44")).toBeTruthy();
  expect(JSON.parse(postCalls[0].body)).toMatchObject({ duration_minutes: 27 });
});
test("takeaway has one pickup time and the checkout hides customer balances", async () => {
  walletBalance = 200000;
  render(<Harness />);
  await selectSlot();
  expect(screen.queryByText("2 000 ₽")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "С собой" }));
  await screen.findByText("С собой · 12:00 МСК");
  expect(screen.queryByRole("combobox")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: /Подтвердить · 145/ }));
  const ticket = await screen.findByRole("article", { name: "Талон заказа" });
  await within(ticket).findByText("С собой · Время выдачи");
  expect(within(ticket).getByText("12:00")).toBeTruthy();
  expect(JSON.parse(postCalls[0].body)).toMatchObject({ fulfillment_type: "TAKEAWAY", duration_minutes: null });
});
test("order stages illuminate one segment at a time and cancellation stays separate", async () => {
  render(<Harness />);
  await submit();
  const ticket = await screen.findByRole("article", { name: "Талон заказа" });
  const stageList = await within(ticket).findByRole("list", { name: "Этапы заказа" });
  const countSegments = () => stageList.querySelectorAll("[data-complete='true']").length;
  const banner = ticket.querySelector(".order-banner");
  expect(banner?.getAttribute("data-stage")).toBe("PENDING");
  expect(countSegments()).toBe(1);
  for (const [status, heading, count] of [
    ["PREPARING", "Готовится", 2],
    ["READY", "Готов к выдаче", 3],
    ["COMPLETED", "Заказ выдан", 4],
  ] as const) {
    const id = Object.keys(orders)[0];
    orders[id] = { ...orders[id], status };
    await userEvent.click(within(ticket).getByRole("button", { name: "Обновить" }));
    await within(ticket).findByRole("heading", { name: heading });
    expect(banner?.getAttribute("data-stage")).toBe(status);
    expect(countSegments()).toBe(count);
    expect(stageList.children[count - 1].getAttribute("aria-current")).toBe("step");
  }
  const id = Object.keys(orders)[0];
  orders[id] = { ...orders[id], status: "CANCELLED" };
  await userEvent.click(within(ticket).getByRole("button", { name: "Обновить" }));
  await within(ticket).findByRole("heading", { name: "Заказ отменён" });
  expect(within(ticket).queryByRole("list", { name: "Этапы заказа" })).toBeNull();
});

test("saved-card checkout shows masked cards and waits for server settlement", async () => {
  direct = true;
  cards = [{ id: dish, last4: "9072", scheme: "Mir" }];
  render(<Harness />);
  await selectSlot();
  await userEvent.click(await screen.findByRole("button", { name: "Способ оплаты" }));
  const sheet = screen.getByRole("dialog", { name: "Способ оплаты" });
  await userEvent.click(within(sheet).getByRole("button", { name: /Карта •••• 9072 Mir/ }));
  expect(within(sheet).getByRole("button", { name: /Карта •••• 9072 Mir/ }).getAttribute("aria-pressed")).toBe("true");
  await waitFor(() => expect(within(sheet).getByRole<HTMLButtonElement>("button", { name: "Оплатить" }).disabled).toBe(false));
  await userEvent.click(within(sheet).getByRole("button", { name: "Оплатить" }));
  await screen.findByRole("heading", { name: "Проверяем оплату" });
  expect(complete).not.toHaveBeenCalled();
  expect(postCalls).toHaveLength(1);
  expect(JSON.parse(postCalls[0].body).saved_card_id).toBe(dish);
  directState = "paid";
  await act(async () => { await client.invalidateQueries({ queryKey: ["own-orders", accountA, "checkout"] }); });
  const ticket = await screen.findByRole("article", { name: "Талон заказа" });
  await within(ticket).findByText("Оплачено картой");
  expect(complete).toHaveBeenCalledTimes(1);
});

test.each(["abandoned", "review", "refund_pending"] as const)(
  "reopening a released checkout (%s) preserves the cart and allows a new payment",
  async (releasedState) => {
    direct = true;
    directState = releasedState;
    const previous = {
      ...createIntent(accountA, [{ id: dish, quantity: 1 }], {
        fulfillment_type: "TAKEAWAY", start_time: "2099-11-04T09:00:00Z", duration_minutes: null,
      }, 14500),
      saved_card_id: null,
    };
    directKey = previous.key;
    persistIntent(sessionStorage, previous);

    render(<Harness />);
    await screen.findByText(/можно оформить новый заказ/i);
    expect(readIntent(sessionStorage)).toBeNull();
    expect(complete).not.toHaveBeenCalled();
    await selectSlot();
    const pay = screen.getByRole<HTMLButtonElement>("button", { name: "Оплатить" });
    await waitFor(() => expect(pay.disabled).toBe(false));
    await userEvent.click(pay);
    await screen.findByRole("heading", { name: "Проверяем оплату" });
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0].key).not.toBe(previous.key);
    expect(JSON.parse(postCalls[0].body).order.items).toEqual([{ menu_item_id: dish, quantity: 1 }]);
  },
);

test("new-card checkout uses the provider's default payment methods", async () => {
  const renderWidget = vi.fn().mockResolvedValue(undefined);
  const createWidget = vi.fn(function () {
    return { on: vi.fn(), render: renderWidget, destroy: vi.fn() };
  });
  vi.stubGlobal("YooMoneyCheckoutWidget", createWidget);

  render(<NewCardSheet token="test-widget-token" onDismiss={vi.fn()} />);

  await waitFor(() => expect(renderWidget).toHaveBeenCalledWith("yookassa-checkout-form"));
  expect(createWidget).toHaveBeenCalledWith({
    confirmation_token: "test-widget-token",
    error_callback: expect.any(Function),
  });
});

test("removing the selected card falls back to new card", async () => {
  direct = true;
  cards = [{ id: dish, last4: "9072", scheme: null }];
  render(<Harness />);
  await userEvent.click(await screen.findByRole("button", { name: "Способ оплаты" }));
  const sheet = screen.getByRole("dialog", { name: "Способ оплаты" });
  await userEvent.click(within(sheet).getByRole("button", { name: "Карта •••• 9072" }));
  await userEvent.click(within(sheet).getByRole("button", { name: "Удалить выбранную карту" }));
  await userEvent.click(within(sheet).getByRole("button", { name: "Удалить карту" }));
  await waitFor(() => expect(within(sheet).queryByRole("button", { name: "Карта •••• 9072" })).toBeNull());
  expect(within(sheet).getByRole("button", { name: "Новая карта" }).getAttribute("aria-pressed")).toBe("true");
});
