import { AuthApiError } from "./auth.ts";
import type { CheckoutIntent, FulfillmentType } from "./checkout";

const MAX = 2 ** 31 - 1;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const STATUS_LABELS = {
  PENDING: "Ожидает приготовления",
  PREPARING: "Готовится",
  READY: "Готов к выдаче",
  COMPLETED: "Выдан",
  CANCELLED: "Отменён",
} as const;
export type OrderStatus = keyof typeof STATUS_LABELS;
export type PaymentStatus = "NOT_REQUIRED" | "DEMO_PAID" | "DEMO_REFUNDED" | "PAID" | "REFUND_PENDING" | "REFUNDED" | "REFUND_FAILED" | "UNKNOWN";
export function paymentLabel(status: PaymentStatus): string {
  return {
    NOT_REQUIRED: "Оплата не требовалась",
    DEMO_PAID: "Оплачено демосредствами",
    DEMO_REFUNDED: "Демосредства возвращены",
    PAID: "Оплачено картой",
    REFUND_PENDING: "Возврат обрабатывается",
    REFUNDED: "Оплата возвращена",
    REFUND_FAILED: "Возврат требует проверки",
    UNKNOWN: "Данные об оплате не получены",
  }[status];
}
export type Wallet = {
  user_id: string;
  balance: number;
  currency: "RUB";
  demo: true;
  checkout_payment_enabled: boolean;
  paymaster_test_enabled: boolean;
};
export type Order = {
  id: string;
  order_number: string;
  user_id: string;
  slot_id: string | null;
  fulfillment_type: FulfillmentType | null;
  slot_start_time: string;
  slot_end_time: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total_amount: number;
  version: number;
  created_at: string;
  updated_at: string;
  items: {
    id: string;
    menu_item_id: string;
    quantity: number;
    price_at_moment: number;
    name_at_moment: string;
  }[];
};
export type OrderPage = {
  items: Order[];
  total: number;
  offset: number;
  limit: number;
};
export type BookingOption = {
  start_time: string;
  end_time: string | null;
  duration_minutes: number | null;
  duration_options: number[];
};
export class OrderApiError extends AuthApiError {
  readonly code: string | null;
  readonly totalAmount: number | null;
  constructor(
    status: number,
    code: string | null,
    totalAmount: number | null = null,
  ) {
    super("Order request failed", status);
    this.name = "OrderApiError";
    this.code = code;
    this.totalAmount = totalAmount;
  }
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid order data");
  return value as Record<string, unknown>;
}
function uuid(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value))
    throw new Error("Invalid order ID");
  return value.toLowerCase();
}
function integer(value: unknown, min = 0): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > MAX
  )
    throw new Error("Invalid order integer");
  return value;
}
function text(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.length || value.length > max)
    throw new Error("Invalid order text");
  return value;
}
function date(value: unknown): string {
  const s = text(value, 64);
  if (!/(Z|[+-]\d\d:\d\d)$/.test(s) || !Number.isFinite(Date.parse(s)))
    throw new Error("Invalid order time");
  return s;
}
export function decodeOrder(value: unknown, accountId: string): Order {
  const row = object(value);
  const payment = row.payment_status === undefined ? "UNKNOWN" : row.payment_status;
  if ((row.payment_status !== undefined && !["NOT_REQUIRED", "DEMO_PAID", "DEMO_REFUNDED", "PAID", "REFUND_PENDING", "REFUNDED", "REFUND_FAILED"].includes(payment as string)) ||
      (["DEMO_REFUNDED", "REFUND_PENDING", "REFUNDED", "REFUND_FAILED"].includes(payment as string) && row.status !== "CANCELLED"))
    throw new Error("Invalid payment evidence");
  if (
    uuid(row.user_id) !== accountId ||
    typeof row.status !== "string" ||
    !Object.hasOwn(STATUS_LABELS, row.status) ||
    !Array.isArray(row.items) ||
    row.items.length < 1 ||
    row.items.length > 100
  )
    throw new Error("Invalid own order");
  const items = row.items.map((value) => {
    const r = object(value);
    return {
      id: uuid(r.id),
      menu_item_id: uuid(r.menu_item_id),
      quantity: integer(r.quantity, 1),
      price_at_moment: integer(r.price_at_moment),
      name_at_moment: text(r.name_at_moment, 256),
    };
  });
  const total = integer(row.total_amount);
  if (
    items.reduce(
      (sum, line) => sum + line.price_at_moment * line.quantity,
      0,
    ) !== total ||
    new Set(items.map((i) => i.menu_item_id)).size !== items.length
  )
    throw new Error("Invalid order total");
  const mode = row.fulfillment_type ?? null;
  if (mode !== null && mode !== "DINE_IN" && mode !== "TAKEAWAY")
    throw new Error("Invalid fulfillment type");
  const start = date(row.start_time ?? row.slot_start_time);
  const end = mode === "TAKEAWAY" ? null : date(row.end_time ?? row.slot_end_time);
  if (end && Date.parse(start) >= Date.parse(end))
    throw new Error("Invalid booking interval");
  return {
    id: uuid(row.id),
    order_number: text(row.order_number, 64),
    user_id: uuid(row.user_id),
    slot_id: row.slot_id == null ? null : uuid(row.slot_id),
    fulfillment_type: mode,
    slot_start_time: start,
    slot_end_time: end,
    status: row.status as OrderStatus,
    payment_status: payment as PaymentStatus,
    total_amount: total,
    version: integer(row.version, 1),
    created_at: date(row.created_at),
    updated_at: date(row.updated_at),
    items,
  };
}
async function request(
  path: string,
  token: string,
  init: RequestInit = {},
  fetcher: typeof fetch = fetch,
): Promise<unknown> {
  const response = await fetcher(`/api/v1/orders${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...init.headers,
    },
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    signal: init.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(12000)])
      : AbortSignal.timeout(12000),
  });
  if (!response.ok) {
    let code: string | null = null,
      total: number | null = null;
    try {
      const detail = object(object(await response.json()).detail);
      if (typeof detail.code === "string") code = detail.code;
      if (typeof detail.total_amount === "number")
        total = integer(detail.total_amount);
    } catch {
      /* Non-contract failures remain explicit HTTP errors. */
    }
    throw new OrderApiError(response.status, code, total);
  }
  return response.status === 204 ? null : response.json();
}
export type SavedCard = { id: string; last4: string; scheme: string | null };
const checkoutStates = ["pending", "paid", "canceled", "expired", "abandoned", "review",
  "refund_pending", "refunded", "refund_failed"] as const;
export type DirectCheckout = {
  id: string;
  state: typeof checkoutStates[number];
  amount: number;
  expires_at: string;
  confirmation_token: string | null;
  order_id: string | null;
};
function directCheckout(value: unknown): DirectCheckout {
  const row = object(value);
  const state = checkoutStates.find((option) => option === row.state);
  if (!state) throw new Error("Invalid checkout status");
  return {
    id: uuid(row.id), amount: integer(row.amount), state,
    expires_at: date(row.expires_at),
    confirmation_token: row.confirmation_token === null ? null : text(row.confirmation_token, 256),
    order_id: row.order_id === null ? null : uuid(row.order_id),
  };
}
export async function loadPaymentMethods(token: string, signal?: AbortSignal) {
  const data = object(await request("/checkout/methods", token, { signal }));
  if (typeof data.enabled !== "boolean" || !Array.isArray(data.cards)) throw new Error("Invalid payment methods");
  const cards: SavedCard[] = data.cards.map((value) => {
    const row = object(value);
    const last4 = text(row.last4, 4);
    if (!/^[0-9]{4}$/.test(last4)) throw new Error("Invalid saved card");
    return { id: uuid(row.id), last4, scheme: row.scheme === null ? null : text(row.scheme, 32) };
  });
  return { enabled: data.enabled, cards };
}
export async function removeSavedCard(token: string, id: string) {
  await request("/checkout/methods/" + uuid(id), token, { method: "DELETE" });
}
export async function beginDirectCheckout(intent: CheckoutIntent, token: string) {
  return directCheckout(await request("/checkout", token, {
    method: "POST",
    headers: { "Idempotency-Key": intent.key },
    body: JSON.stringify({ order: intent.body, saved_card_id: intent.saved_card_id ?? null }),
  }));
}
export async function loadDirectCheckout(token: string, id: string, signal?: AbortSignal) {
  return directCheckout(await request("/checkout/" + uuid(id), token, { signal }));
}
export async function loadCheckoutByKey(token: string, key: string, signal?: AbortSignal) {
  const data = await request("/checkout/request/" + uuid(key), token, { signal });
  return data === null ? null : directCheckout(data);
}
export async function loadActiveCheckout(token: string, signal?: AbortSignal) {
  const data = await request("/checkout/active", token, { signal });
  return data === null ? null : directCheckout(data);
}
export async function abandonDirectCheckout(token: string, id: string) {
  return directCheckout(await request("/checkout/" + uuid(id), token, { method: "DELETE" }));
}

export async function loadWallet(
  accountId: string,
  token: string,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<Wallet> {
  const row = object(await request("/wallet", token, { signal }, fetcher));
  if (uuid(row.user_id) !== accountId || row.demo !== true || row.currency !== "RUB" ||
      typeof row.checkout_payment_enabled !== "boolean")
    throw new Error("Invalid own demo wallet");
  return { user_id: uuid(row.user_id), balance: integer(row.balance), currency: "RUB",
    demo: true, checkout_payment_enabled: row.checkout_payment_enabled,
    paymaster_test_enabled: row.paymaster_test_enabled === true };
}
const invoiceStates = ["UNISSUED", "OPEN", "CONFIRMING", "EXPIRED", "PAID"] as const;
export type InvoiceState = typeof invoiceStates[number];
export type Topup = {
  id: string;
  amount: number;
  status: "PENDING" | "PAID";
  invoice_state: InvoiceState;
  created_at: string;
};

function parseTopup(value: unknown): Topup {
  const row = object(value);
  if (row.currency !== "RUB" || row.provider !== "PAYMASTER_TEST" ||
      (row.status !== "PENDING" && row.status !== "PAID"))
    throw new Error("Invalid test top-up");
  return {
    id: uuid(row.id), amount: integer(row.amount, 1),
    status: row.status,
    invoice_state: invoiceStates.find((state) => state === row.invoice_state)
      ?? (row.status === "PAID" ? "PAID" : "OPEN"),
    created_at: date(row.created_at),
  };
}

function parseInvoice(value: unknown): Topup & { invoice_url: string | null } {
  const row = object(value);
  const link = row.invoice_url;
  if (link !== null && (typeof link !== "string" || !/^https:\/\/t\.me\/(?:\$|invoice\/)[\w=-]+$/.test(link)))
    throw new Error("Invalid Telegram invoice link");
  return { ...parseTopup(row), invoice_url: link };
}

export async function createTopup(token: string, amount: number, key: string) {
  return parseInvoice(await request("/wallet/topups", token, {
    method: "POST", headers: { "Idempotency-Key": key }, body: JSON.stringify({ amount }),
  }));
}

export async function resumeTopup(token: string, id: string) {
  const invoice = parseInvoice(await request(`/wallet/topups/${id}/invoice`, token, { method: "POST" }));
  if (invoice.id !== id) throw new Error("Unexpected test top-up ID");
  return invoice;
}

export async function loadTopup(token: string, id: string, signal?: AbortSignal): Promise<Topup> {
  const result = parseTopup(await request(`/wallet/topups/${id}`, token, { signal }));
  if (result.id !== id) throw new Error("Unexpected test top-up ID");
  return result;
}

export async function loadTopups(token: string, offset: number, signal?: AbortSignal): Promise<Topup[]> {
  const result = await request(`/wallet/topups?limit=20&offset=${offset}`, token, { signal });
  if (!Array.isArray(result)) throw new Error("Invalid top-up history");
  return result.map(parseTopup);
}

export async function createOrder(
  intent: CheckoutIntent,
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<Order> {
  const order = decodeOrder(
    await request(
      "/",
      token,
      {
        method: "POST",
        headers: { "Idempotency-Key": intent.key },
        body: JSON.stringify(intent.body),
      },
      fetcher,
    ),
    intent.account_id,
  );
  const actual = order.items
    .map((i) => ({ menu_item_id: i.menu_item_id, quantity: i.quantity }))
    .sort((a, b) => a.menu_item_id.localeCompare(b.menu_item_id));
  const body = intent.body;
  const sameBooking = "slot_id" in body
    ? order.slot_id === body.slot_id
    : order.fulfillment_type === body.fulfillment_type &&
      Date.parse(order.slot_start_time) === Date.parse(body.start_time) &&
      (body.duration_minutes === null ? order.slot_end_time === null :
        order.slot_end_time !== null && Date.parse(order.slot_end_time) - Date.parse(body.start_time) === body.duration_minutes * 60000);
  if (
    !sameBooking ||
    order.total_amount !== intent.body.expected_total_amount ||
    JSON.stringify(actual) !== JSON.stringify(intent.body.items)
  )
    throw new Error("Order response does not match intent");
  return order;
}
export async function loadOrders(
  accountId: string,
  token: string,
  offset = 0,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<OrderPage> {
  const row = object(
    await request(
      `/?limit=10&offset=${integer(offset)}`,
      token,
      { signal },
      fetcher,
    ),
  );
  if (
    !Array.isArray(row.items) ||
    row.items.length > 10 ||
    integer(row.limit) !== 10 ||
    integer(row.offset) !== offset
  )
    throw new Error("Invalid order page");
  const items = row.items.map((value) => decodeOrder(value, accountId));
  const total = integer(row.total);
  if (
    new Set(items.map((i) => i.id)).size !== items.length ||
    total < items.length
  )
    throw new Error("Invalid order page");
  return { items, total, offset, limit: 10 };
}
export async function loadOrder(
  id: string,
  accountId: string,
  token: string,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<Order> {
  const order = decodeOrder(
    await request(`/${uuid(id)}`, token, { signal }, fetcher),
    accountId,
  );
  if (order.id !== id) throw new Error("Wrong order response");
  return order;
}
export async function cancelOrder(
  order: Order,
  accountId: string,
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<Order> {
  const result = decodeOrder(
    await request(
      `/${uuid(order.id)}/cancel`,
      token,
      {
        method: "POST",
        body: JSON.stringify({ expected_version: integer(order.version, 1) }),
      },
      fetcher,
    ),
    accountId,
  );
  if (
    result.id !== order.id ||
    result.status !== "CANCELLED" ||
    result.version < order.version
  )
    throw new Error("Invalid cancellation response");
  return result;
}
export async function loadAvailability(
  token: string, day: string, mode: FulfillmentType, time: string, duration: number | null,
  signal?: AbortSignal, fetcher: typeof fetch = fetch,
): Promise<{ selection: BookingOption | null; alternatives: BookingOption[] }> {
  const params = new URLSearchParams({ date: day, fulfillment_type: mode });
  if (time) params.set("time", time);
  if (duration !== null && mode === "DINE_IN") params.set("duration_minutes", String(duration));
  const row = object(await request("/availability?" + params, token, { signal }, fetcher));
  if (row.date !== day || row.fulfillment_type !== mode || !Array.isArray(row.alternatives))
    throw new Error("Invalid booking availability");
  function option(value: unknown): BookingOption {
    const o = object(value);
    const start = date(o.start_time);
    if (!Array.isArray(o.duration_options)) throw new Error("Invalid duration options");
    const durations = o.duration_options.map((n) => integer(n, 1));
    if (mode === "TAKEAWAY") {
      if (o.end_time !== null || o.duration_minutes !== null || durations.length)
        throw new Error("Invalid takeaway");
      return { start_time: start, end_time: null, duration_minutes: null, duration_options: [] };
    }
    const end = date(o.end_time), duration = integer(o.duration_minutes, 1);
    if (!durations.includes(duration) || Date.parse(end) - Date.parse(start) !== duration * 60000)
      throw new Error("Invalid dining duration");
    return { start_time: start, end_time: end, duration_minutes: duration, duration_options: durations };
  }
  return { selection: row.selection === null ? null : option(row.selection), alternatives: row.alternatives.map(option) };
}
export function canCancel(
  order: Order,
  accountId: string,
  now = Date.now(),
): boolean {
  return (
    order.user_id === accountId &&
    order.status === "PENDING" &&
    Date.parse(order.slot_start_time) > now
  );
}
export function formatSlot(start: string, end: string): string {
  const day = new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Europe/Moscow",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date(start));
  const time = new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Europe/Moscow",
    hour: "2-digit",
    minute: "2-digit",
  });
  const endDay = new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Europe/Moscow",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date(end));
  return `${day}, ${time.format(new Date(start))}–${day === endDay ? "" : endDay + ", "}${time.format(new Date(end))} МСК`;
}
export function orderFailure(error: unknown): string {
  if (error instanceof OrderApiError) {
    const messages: Record<string, string> = {
      PAYMENT_IN_PROGRESS: "Проверяем предыдущую оплату. Повторное списание пока недоступно.",
      PAYMENT_REQUIRED: "Обновите оформление, чтобы оплатить заказ картой.",
      CARD_NOT_FOUND: "Карта недоступна. Выберите другой способ оплаты.",
      TOTAL_TOO_SMALL: "Минимальная сумма оплаты картой — 1 ₽.",
      TOTAL_TOO_LARGE: "Сумма заказа превышает допустимый предел.",
      PRICE_CHANGED: "Цена изменилась. Подтвердите новую сумму перед заказом.",
      BOOKING_UNAVAILABLE: "Это время больше недоступно. Выберите ближайшее свободное время.",
      SLOT_FULL: "Все места заняты. Выберите другое время.",
      SLOT_CLOSED: "Приём заказов на это время завершён.",
      SLOT_STARTED: "Время выдачи уже началось. Отмена недоступна.",
      SLOT_NOT_FOUND: "Это время больше недоступно. Выберите другое.",
      VERSION_CONFLICT:
        "Заказ изменился. Обновите статус перед следующим действием.",
      CANNOT_CANCEL: "Заказ уже готовится или выдан — отменить его нельзя.",
      INSUFFICIENT_FUNDS:
        "Оплата недоступна в текущем режиме.",
      IDEMPOTENCY_CONFLICT:
        "Сохранённый запрос не совпадает с ранее отправленным. Проверьте историю заказов.",
      INSUFFICIENT_STOCK: "Одно из блюд закончилось или осталось меньше порций. Проверьте корзину.",
      ITEM_UNAVAILABLE: "Одно из блюд недоступно. Обновите меню.",
      DISH_UNAVAILABLE: "Одно из блюд недоступно. Обновите меню.",
      MENU_ITEM_NOT_FOUND: "Одно из блюд больше недоступно. Обновите меню.",
    };
    if (error.code && messages[error.code]) return messages[error.code];
    if (error.status === 401) return "Войдите в аккаунт, чтобы продолжить.";
    if (error.status === 403) return "Это действие недоступно вашему аккаунту.";
    if (error.status === 404)
      return "Заказ не найден или недоступен этому аккаунту.";
  }
  return "Не удалось подтвердить результат. Проверьте подключение и обновите данные.";
}
