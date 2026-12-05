"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import {
  BottomAction, CAMPUS, ScreenHeader, Sheet, moscowDate, moscowDay, moscowTime,
  pickupTime, portionLabel, totalPortions,
} from "@/components/customer-ui";
import { NewCardSheet, PaymentFooter, PaymentMethods } from "@/components/card-checkout";
import { DishPhoto } from "@/components/dish-photo";
import { useAuth } from "@/components/auth-provider";
import {
  createIntent,
  persistIntent,
  readIntent,
  removeIntent,
  type CheckoutIntent, type FulfillmentType,
} from "@/lib/checkout";
import { loadItem, money, type CartLine, type MenuItem } from "@/lib/menu";
import {
  canCancel,
  cancelOrder,
  createOrder,
  loadOrder,
  loadOrders,
  loadAvailability,
  abandonDirectCheckout,
  beginDirectCheckout,
  loadActiveCheckout,
  loadCheckoutByKey,
  loadDirectCheckout,
  loadPaymentMethods,
  removeSavedCard,
  type DirectCheckout,
  paymentLabel,
  orderFailure,
  OrderApiError,
  STATUS_LABELS,
  type Order,
} from "@/lib/orders";

type CheckoutProps = {
  cart: CartLine[];
  total: number | null;
  onComplete: (intent: CheckoutIntent) => void;
  active: boolean;
  items: MenuItem[];
  onBack: () => void;
  onHistory: () => void;
  onMenu: () => void;
  onOrder: (id: string, accepted: boolean) => void;
  onJournal: (present: boolean) => void;
};
const knownRejections = new Set([
  "BOOKING_UNAVAILABLE",
  "PRICE_CHANGED",
  "CARD_NOT_FOUND",
  "PAYMENT_IN_PROGRESS",
  "SLOT_FULL",
  "SLOT_CLOSED",
  "SLOT_NOT_FOUND",
  "TOTAL_TOO_LARGE",
  "TOTAL_TOO_SMALL",
  "INSUFFICIENT_FUNDS",
  "INSUFFICIENT_STOCK",
  "MENU_ITEM_NOT_FOUND",
  "MENU_ITEM_UNAVAILABLE",
  "DISH_UNAVAILABLE",
  "ITEM_UNAVAILABLE",
]);

export function CheckoutPanel(props: CheckoutProps) {
  const auth = useAuth();
  if (auth.status !== "authenticated" || !auth.credentials) return null;
  if (auth.credentials.user.role !== "CLIENT")
    return <p className="inline-note">Для заказа нужен аккаунт посетителя.</p>;
  return (
    <CheckoutSession
      key={auth.credentials.user.id}
      accountId={auth.credentials.user.id}
      {...props}
    />
  );
}
function CheckoutSession({
  accountId,
  cart,
  total,
  onComplete, active, items, onBack, onHistory, onMenu, onOrder, onJournal,
}: CheckoutProps & { accountId: string }) {
  const auth = useAuth(),
    client = useQueryClient();
  const [intent, setIntent] = useState<CheckoutIntent | null>(null),
    [ready, setReady] = useState(false),
    [storageError, setStorageError] = useState(false);
  const [mode, setMode] = useState<FulfillmentType>("DINE_IN"),
    [time, setTime] = useState(""),
    [stayMinutes, setStayMinutes] = useState<string | null>(null),
    [submission, setSubmission] = useState<"new" | "recovery" | null>(null),
    [failure, setFailure] = useState("");
  const [price, setPrice] = useState<{
      total: number;
      cart: string;
      booking: string;
      previous: number;
    } | null>(null),
    [ticket, setTicket] = useState<string | null>(null);
  const recoveryHeading = useRef<HTMLHeadingElement>(null);
  const [clearWarning, setClearWarning] = useState(false);
  const busy = submission !== null;
  const lock = useRef(false),
    mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    try {
      setIntent(readIntent(sessionStorage));
    } catch {
      setStorageError(true);
    }
    setReady(true);
    return () => {
      mounted.current = false;
    };
  }, []);
  const [selectedCard, setSelectedCard] = useState<string | null | undefined>(undefined);
  const [showMethods, setShowMethods] = useState(false);
  const [showWidget, setShowWidget] = useState(false);
  const [currentCheckout, setCurrentCheckout] = useState<DirectCheckout | null>(null);
  const handledCheckout = useRef<string | null>(null);
  const methods = useQuery({
    queryKey: ["own-orders", accountId, "payment-methods"],
    queryFn: ({ signal }) =>
      auth.withAccount(accountId, (token) => loadPaymentMethods(token, signal)),
    enabled: active,
    retry: false,
  });
  const selectedMethod = selectedCard === undefined
    ? methods.data?.cards[0]
    : methods.data?.cards.find((card) => card.id === selectedCard);
  const direct = methods.data?.enabled === true;
  const paymentKey = intent?.account_id === accountId && intent.saved_card_id !== undefined
    ? intent.key : null;
  const checkout = useQuery({
    queryKey: ["own-orders", accountId, "checkout", currentCheckout?.id ?? paymentKey ?? "active"],
    queryFn: ({ signal }) => auth.withAccount(accountId, (token) => currentCheckout
      ? loadDirectCheckout(token, currentCheckout.id, signal)
      : paymentKey ? loadCheckoutByKey(token, paymentKey, signal) : loadActiveCheckout(token, signal)),
    enabled: active && ready && (methods.isSuccess || !!paymentKey || currentCheckout !== null),
    refetchInterval: (query) => query.state.data ? 3000 : false,
    retry: false,
  });
  const payment = checkout.data ?? currentCheckout;
  const paymentOpen = payment !== null && payment.id !== handledCheckout.current;

  useEffect(() => {
    if (!active || !payment || lock.current || handledCheckout.current === payment.id) return;
    if (!["paid", "canceled", "expired", "refunded", "refund_failed"].includes(payment.state)) return;
    handledCheckout.current = payment.id;
    setShowWidget(false);
    setCurrentCheckout(null);
    if (intent && paymentKey) {
      try {
        removeIntent(sessionStorage, intent.key);
        setIntent(null);
        onJournal(false);
      } catch {
        setStorageError(true);
      }
    }
    void client.invalidateQueries({ queryKey: ["own-orders", accountId] });
    void client.invalidateQueries({ queryKey: ["menu-items"] });
    void client.invalidateQueries({ queryKey: ["menu-item"] });
    if (payment.order_id && payment.state === "paid") {
      if (intent && paymentKey) onComplete(intent);
      onOrder(payment.order_id, true);
    } else {
      const statusText: Record<string, string> = {
        canceled: "Оплата отменена или отклонена. Можно попробовать снова.",
        expired: "Время брони истекло. Выберите время и повторите оплату.",
        refunded: "Заказ не создан. Оплата возвращена.",
        refund_failed: "Возврат требует проверки. Обратитесь в поддержку.",
      };
      setFailure(statusText[payment.state] ?? "");
    }
  }, [accountId, active, client, intent, onComplete, onJournal, onOrder, payment, paymentKey]);

  function closeWidget() {
    setShowWidget(false);
    void checkout.refetch();
  }
  async function abandon() {
    if (!payment || lock.current || auth.busy) return;
    lock.current = true;
    setSubmission("recovery");
    try {
      setCurrentCheckout(await auth.withAccount(accountId, (token) =>
        abandonDirectCheckout(token, payment.id)));
      setShowWidget(false);
      void checkout.refetch();
    } catch (error) {
      setFailure(orderFailure(error));
    } finally {
      lock.current = false;
      setSubmission(null);
    }
  }
  async function removeCard(id: string) {
    await auth.withAccount(accountId, (token) => removeSavedCard(token, id));
    if (selectedMethod?.id === id) setSelectedCard(null);
    await methods.refetch();
  }
  const now = Date.now();
  const today = moscowDay(now);
  const expiredTime = Boolean(time && Date.parse(today + "T" + time + ":00+03:00") <= now);
  const availability = useQuery({
    queryKey: ["own-orders", accountId, "availability", today, mode, time],
    queryFn: ({ signal }) => auth.withAccount(accountId, (token) =>
      loadAvailability(token, today, mode, time, null, signal)),
    enabled: active && !intent && !storageError,
    refetchInterval: 30000,
    refetchOnWindowFocus: "always",
    refetchOnReconnect: "always",
    retry: 1,
  });
  const selected = time && !expiredTime ? availability.data?.selection : null;
  const maximumDuration = selected && mode === "DINE_IN"
    ? Math.max(selected.duration_minutes ?? 0, ...selected.duration_options) : null;
  const duration = maximumDuration === null ? null : Number(stayMinutes ?? maximumDuration);
  const invalidDuration = duration !== null &&
    (!Number.isInteger(duration) || duration < 1 || duration > (maximumDuration ?? 0));
  const endTime = selected && duration && !invalidDuration
    ? new Date(Date.parse(selected.start_time) + duration * 60_000).toISOString() : null;
  const suggestions = availability.data?.alternatives ?? [];
  const bookingStamp = JSON.stringify([mode, selected?.start_time, duration]);
  const cartStamp = JSON.stringify(
    cart
      .map((line) => ({ menu_item_id: line.id, quantity: line.quantity }))
      .sort((a, b) => a.menu_item_id.localeCompare(b.menu_item_id)),
  );
  const priceApplicable =
    price && price.cart === cartStamp && price.booking === bookingStamp;
  const valid =
    ready &&
    !storageError &&
    !intent &&
    cart.length > 0 &&
    total !== null &&
    selected &&
    !invalidDuration &&
    availability.isSuccess && !availability.isFetching && moscowDay(selected.start_time) === today &&
    Date.parse(selected.start_time) > Date.now() &&
    !auth.busy;
  const paymentReady = methods.isSuccess && checkout.isSuccess && !paymentOpen;
  async function send(saved: CheckoutIntent, recovering: boolean) {
    if (lock.current || auth.busy) return;
    lock.current = true;
    setSubmission(recovering ? "recovery" : "new");
    setFailure("");
    let attempted = false;
    try {
      if (saved.account_id !== accountId)
        throw new Error("Wrong account intent");
      persistIntent(sessionStorage, saved);
      setIntent(saved);
      onJournal(true);
      setStorageError(false);
      attempted = true;
      if (saved.saved_card_id !== undefined) {
        const started = await auth.withAccount(accountId, (token) => beginDirectCheckout(saved, token));
        if (mounted.current) {
          setCurrentCheckout(started);
          setShowWidget(saved.saved_card_id === null);
        }
        return;
      }
      const result = await auth.withAccount(accountId, (t) =>
        createOrder(saved, t),
      );
      if (!mounted.current) return;

      void client.invalidateQueries({ queryKey: ["menu-items"] });
      void client.invalidateQueries({ queryKey: ["menu-item"] });
      void client.invalidateQueries({ queryKey: ["own-orders", accountId] });
      try {
        removeIntent(sessionStorage, saved.key);
      } catch {
        setTicket(result.id);
        setStorageError(true);
        setFailure(
          "Заказ подтверждён, но ключ восстановления не удалось удалить. Новый заказ заблокирован; сначала проверьте талон и историю.",
        );
        return;
      }
      setIntent(null);
      setPrice(null);
      setTime("");
      setStayMinutes(null);
      onComplete(saved);
      onOrder(result.id, !recovering);
    } catch (error) {
      if (!mounted.current) return;
      if (!attempted) {
        setStorageError(true);
        setFailure(
          "Не удалось надёжно сохранить запрос. Заказ не отправлен. Проверьте доступ к хранилищу вкладки.",
        );
        return;
      }
      const rejection =
        (!recovering || saved.saved_card_id !== undefined) &&
        error instanceof OrderApiError &&
        error.code &&
        knownRejections.has(error.code);
      if (rejection && error.code === "CARD_NOT_FOUND") {
        setSelectedCard(null);
        void methods.refetch();
      }
      if (rejection && error.code === "PAYMENT_IN_PROGRESS") void checkout.refetch();
      if (rejection && error.code === "INSUFFICIENT_STOCK") {
        void client.invalidateQueries({ queryKey: ["menu-item"] });
        void client.invalidateQueries({ queryKey: ["menu-items"] });
      }
      if (rejection) {
        try {
          removeIntent(sessionStorage, saved.key);
          setIntent(null);
          onJournal(false);
          if (error.code === "PRICE_CHANGED" && error.totalAmount !== null)
            setPrice({
              total: error.totalAmount,
              previous: saved.body.expected_total_amount,
              cart: JSON.stringify(saved.body.items),
              booking: bookingStamp,
            });
          if (error.code === "BOOKING_UNAVAILABLE") setPrice(null);
        } catch {
          setStorageError(true);
        }
      }
      setFailure(orderFailure(error));
      void availability.refetch();
    } finally {
      lock.current = false;
      if (mounted.current) setSubmission(null);
    }
  }
  function start(amount: number) {
    if (!valid || !paymentReady || lock.current) return;
    if (Date.parse(selected.start_time) <= Date.now() ||
      moscowDay(selected.start_time) !== moscowDay(Date.now())) {
      setTime("");
      setFailure("Выберите время на сегодня.");
      return;
    }
    try {
      const existing = readIntent(sessionStorage);
      if (existing) {
        setIntent(existing);
        return;
      }
      const next = createIntent(accountId, cart, {
        fulfillment_type: mode, start_time: selected.start_time,
        duration_minutes: duration,
      }, amount);
      setShowMethods(false);
      void send(direct ? { ...next, saved_card_id: selectedMethod?.id ?? null } : next, false);
    } catch {
      setStorageError(true);
      setFailure(
        "Сохранённые данные требуют проверки. Новый запрос не отправлен.",
      );
    }
  }
  function clear() {
    if (lock.current) return;
    try {
      removeIntent(sessionStorage);
      setIntent(null);
      setStorageError(false);
      setFailure("");
      setPrice(null);
      setClearWarning(false);
      onJournal(false);
      if (ticket) {
        onOrder(ticket, true);
        setTicket(null);
      }
    } catch {
      setStorageError(true);
      setFailure("Не удалось очистить данные. Новый заказ заблокирован.");
    }
  }

  useLayoutEffect(() => {
    if (active && priceApplicable) recoveryHeading.current?.focus();
  }, [active, priceApplicable]);

  const showIntent = intent && submission !== "new";
  const recoveringIntent = showIntent && intent.account_id === accountId;
  const displayedTotal = priceApplicable ? price.total : total;
  const startPayment = () => { if (displayedTotal !== null) start(displayedTotal); };
  const recovery = priceApplicable;
  const heading = recovery || showIntent || storageError ? "Оформление" : "Как получите заказ?";
  const summaryArt = (
    <div className="checkout-thumbs">
      {items.slice(0, 3).map((item) => <DishPhoto key={item.id} item={item} />)}
    </div>
  );

  return (
    <section className="scene checkout-scene" aria-labelledby="checkout-heading">
      <div className={"photo-banner checkout-banner " + (recovery ? "lunch-art" : "plane-art")}>
        <ScreenHeader onBack={onBack} />
        <h1 id="checkout-heading">{heading}</h1>
        {!recovery && !showIntent && !storageError && (
          <p>{CAMPUS} · Время московское</p>
        )}
      </div>
      <div className="screen-content checkout-content">
        {!ready ? (
          <p role="status">Проверяем незавершённые запросы…</p>
        ) : storageError ? (
          <div className="checkout-warning" role="alert">
            <p>Хранилище вкладки недоступно или сохранённый запрос повреждён. Оформление заблокировано.</p>
            <button className="text-button" disabled={busy} onClick={() => setClearWarning(true)}>
              Очистить данные с предупреждением
            </button>
          </div>
        ) : paymentOpen ? (
          <section className="checkout-warning" role="status">
            <h2>{payment.state === "refund_pending" ? "Возвращаем оплату" : "Проверяем оплату"}</h2>
            <p>{money(payment.amount)}</p>
            {payment.state === "review" && <p>Проверяем результат списания. Если статус не изменится, обратитесь в поддержку.</p>}
            {payment.state === "abandoned" && <p>Бронь снята. Если списание уже прошло, оформим возврат.</p>}
            {payment.state === "pending" && <p>Бронь до {moscowTime(payment.expires_at)} МСК.</p>}
            {payment.confirmation_token && (
              <button className="primary-button" disabled={busy} onClick={() => setShowWidget(true)}>
                Продолжить оплату
              </button>
            )}
            {payment.state === "pending" && (
              <button className="text-button" disabled={busy} onClick={() => void abandon()}>
                Отменить оформление
              </button>
            )}
            {checkout.isError && <p>Не удалось обновить статус. Проверим ещё раз.</p>}
          </section>
        ) : showIntent ? (
          <div className="checkout-warning" role="status">
            <h2>{recoveringIntent ? "Есть незавершённый запрос" : "Есть запрос другого аккаунта"}</h2>
            {recoveringIntent ? (
              <p>Проверим исходный заказ на {money(intent.body.expected_total_amount)}. Корзина сохранена.</p>
            ) : (
              <p>Вернитесь в исходный аккаунт, чтобы проверить запрос.</p>
            )}
            <button className="text-button" disabled={busy} onClick={onHistory}>Сначала проверить историю</button>
            <button className="text-button" disabled={busy} onClick={() => setClearWarning(true)}>
              Очистить данные с предупреждением
            </button>
          </div>
        ) : priceApplicable ? (
          <div className="checkout-recovery">
            <h2 ref={recoveryHeading} tabIndex={-1}>Цена изменилась</h2>
            <p>Проверьте новый итог.</p>
            {summaryArt}
            <dl className="recovery-totals">
              <div><dt>Было</dt><dd>{money(price.previous)}</dd></div>
              <div><dt>Стало</dt><dd>{money(price.total)}</dd></div>
            </dl>
            {!valid && (
              <button className="text-button" onClick={() => {
                setPrice(null);
                void availability.refetch();
              }}>Выбрать другое время</button>
            )}
          </div>
        ) : (
          <>
            <fieldset className="booking-controls" disabled={busy || auth.busy}>
              <legend className="sr-only">Способ получения и время</legend>
              <div role="group" aria-label="Способ получения" className="booking-mode">
                {(["DINE_IN", "TAKEAWAY"] as const).map((value) => (
                  <button key={value} type="button" aria-pressed={mode === value}
                    onClick={() => { setMode(value); setStayMinutes(null); setFailure(""); }}>
                    {value === "DINE_IN" ? "В зале" : "С собой"}
                  </button>
                ))}
              </div>
              <div className="booking-fields">
                <label>{mode === "DINE_IN" ? "Во сколько придёте?" : "Время выдачи"}
                  <input type="time" step="60" value={time}
                    onChange={(e) => { setTime(e.target.value); setStayMinutes(null); setFailure(""); }} /></label>
              </div>
              {maximumDuration !== null && (
                <label>Время в зале, мин
                  <input type="number" inputMode="numeric" min={1} max={maximumDuration} step={1}
                    value={stayMinutes ?? maximumDuration} aria-invalid={invalidDuration}
                    aria-describedby="stay-duration-limit"
                    onChange={(e) => { setStayMinutes(e.target.value); setFailure(""); }} />
                </label>
              )}
              <div aria-live="polite">
                {availability.isError ? <p role="alert">Не удалось проверить доступность.</p>
                  : expiredTime ? <p>Это время уже прошло. Выберите более позднее время на сегодня.</p>
                  : availability.isFetching ? <p>Проверяем время…</p>
                  : selected ? <>
                    {!invalidDuration && <p className="booking-selection">{mode === "DINE_IN" ? "В зале" : "С собой"} · {pickupTime(selected.start_time, endTime)} МСК</p>}
                    {maximumDuration !== null && <p id="stay-duration-limit" className={invalidDuration ? "error-text" : undefined}>
                      {invalidDuration ? `Укажите целое число от 1 до ${maximumDuration} мин.` : `В зале можно провести до ${maximumDuration} мин.`}
                    </p>}
                  </>
                  : time ? <p>Это время недоступно.</p>
                  : suggestions.length ? <p>Выберите ближайшее время или укажите своё.</p>
                  : <p>Сегодня свободного времени больше нет.</p>}
              </div>
              {availability.isSuccess && !selected && (
                <div className="booking-suggestions" role="group" aria-label="Ближайшее свободное время">
                  {(availability.data.selection && !time ? [availability.data.selection, ...suggestions.filter(
                    (o) => o.start_time !== availability.data.selection?.start_time)] : suggestions).map((o) => (
                    <button key={o.start_time} type="button" onClick={() => {
                      setTime(moscowTime(o.start_time)); setStayMinutes(null); setFailure("");
                    }}>{moscowTime(o.start_time)}</button>
                  ))}
                </div>
              )}
              <button className="text-button" disabled={availability.isFetching}
                onClick={() => void availability.refetch()}>Обновить время</button>
            </fieldset>
            {cart.length > 0 && (
              <section className="checkout-summary">
                <h2>Ваш обед</h2>
                <ul className="checkout-dishes">
                  {cart.map((line) => {
                    const item = items.find((entry) => entry.id === line.id);
                    return <li key={line.id}>
                      {item && <DishPhoto item={item} />}
                      <div><h3>{item?.name ?? "Блюдо недоступно"}</h3>
                        <p>{portionLabel(line.quantity)}{item && <> × {money(item.price)}</>}</p>
                      </div>
                    </li>;
                  })}
                </ul>
                <div><span>Итого · {portionLabel(totalPortions(cart))}</span><strong>{total === null ? "—" : money(total)}</strong></div>
              </section>
            )}
          </>
        )}
        {methods.isError && (
          <p role="alert">Не удалось загрузить способы оплаты. <button className="text-button"
            onClick={() => void methods.refetch()}>Повторить</button></p>
        )}
        {checkout.isError && !paymentOpen && (
          <p role="alert">Не удалось проверить оплату. <button className="text-button"
            onClick={() => void checkout.refetch()}>Повторить</button></p>
        )}
        {failure && (
          <p role="alert" className="order-feedback">
            {failure}
            {recoveringIntent && " Проверьте исходный запрос перед новым заказом."}
          </p>
        )}
        {ticket && <OrderTicket accountId={accountId} id={ticket} accepted onMenu={onMenu} />}
      </div>
      {!ticket && !paymentOpen && (
        <BottomAction>
          {recoveringIntent && !storageError ? (
            <button className="primary-button" disabled={busy || auth.busy} onClick={() => void send(intent, true)}>
              {busy ? "Проверяем результат…" : paymentKey ? "Проверить или продолжить оплату" : "Восстановить исходный заказ"}
            </button>
          ) : ready && !storageError && !showIntent && direct ? (
            <PaymentFooter card={selectedMethod} total={displayedTotal}
              disabled={!valid || !paymentReady} busy={busy}
              onSelect={() => setShowMethods(true)} onPay={startPayment} />
          ) : ready && !storageError && !showIntent ? (
            <button className="primary-button" disabled={!valid || !paymentReady || busy}
              onClick={() => {
                const amount = priceApplicable ? price.total : total;
                if (amount !== null) start(amount);
              }}>
              {submission === "new" ? "Подтверждаем заказ…" : priceApplicable ? "Подтвердить новую сумму · " + money(price.total) :
                total !== null ? "Подтвердить · " + money(total) : "Подтвердить заказ"}
            </button>
          ) : null}
        </BottomAction>
      )}
      {active && showMethods && methods.data?.enabled && !paymentOpen && (
        <PaymentMethods cards={methods.data.cards} selected={selectedMethod?.id ?? null}
          disabled={!valid || !paymentReady || busy}
          onSelect={setSelectedCard} onDismiss={() => setShowMethods(false)}
          onRemove={removeCard} onPay={startPayment} />
      )}
      {active && showWidget && payment?.confirmation_token && (
        <NewCardSheet token={payment.confirmation_token} onDismiss={closeWidget} />
      )}
      {active && clearWarning && (
        <Sheet title="Предупреждение об очистке запроса" alert onDismiss={() => setClearWarning(false)}>
          <p>Заказ мог быть создан. Сначала проверьте историю. Повторное оформление после удаления ключа может создать ещё один заказ.</p>
          <button className="primary-button" disabled={busy} autoFocus onClick={() => setClearWarning(false)}>Вернуться к запросу</button>
          <button className="text-button danger-button" disabled={busy} onClick={clear}>Удалить ключ восстановления</button>
        </Sheet>
      )}
    </section>
  );
}

type HistoryProps = {
  active: boolean;
  onBack: () => void;
  onMenu: () => void;
  onOrder: (id: string) => void;
};

export function OrdersPanel(props: HistoryProps) {
  const auth = useAuth();
  const client = useQueryClient();
  const id = auth.status === "authenticated" && auth.credentials?.user.role === "CLIENT"
    ? auth.credentials.user.id : null;
  useEffect(
    () => () => {
      if (id) {
        void client.cancelQueries({ queryKey: ["own-orders", id] });
        client.removeQueries({ queryKey: ["own-orders", id] });
      }
    },
    [client, id],
  );
  return id ? <OrderHistory key={id} accountId={id} {...props} /> : null;
}

function OrderHistory({ accountId, active, onBack, onMenu, onOrder }: HistoryProps & { accountId: string }) {
  const auth = useAuth();
  const [offset, setOffset] = useState(0);
  const lastOrder = useRef<string | null>(null);
  const viewport = useRef<HTMLElement>(null);
  const scroll = useRef(0);
  const history = useQuery({
    queryKey: ["own-orders", accountId, "history", offset],
    queryFn: ({ signal }) => auth.withAccount(accountId, (t) => loadOrders(accountId, t, offset, signal)),
    enabled: active,
    retry: 1,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  });
  useLayoutEffect(() => {
    const scene = viewport.current;
    if (!active || !lastOrder.current || !scene) return;
    const frame = requestAnimationFrame(() => {
      scene.scrollTop = scroll.current;
      const row = Array.from(scene.querySelectorAll<HTMLButtonElement>("[data-history-order]"))
        .find((button) => button.dataset.historyOrder === lastOrder.current);
      (row ?? scene.querySelector<HTMLElement>("#orders-heading"))?.focus({ preventScroll: true });
      lastOrder.current = null;
    });
    return () => cancelAnimationFrame(frame);
  }, [active]);
  const today = moscowDay(Date.now());
  const orders = history.data?.items ?? [];
  const highlighted = orders.filter((order) => (moscowDay(order.slot_start_time) === today || moscowDay(order.created_at) === today) &&
    order.status !== "COMPLETED" && order.status !== "CANCELLED");
  const remaining = orders.filter((order) => !highlighted.includes(order));
  function open(id: string) {
    lastOrder.current = id;
    scroll.current = viewport.current?.scrollTop ?? 0;
    onOrder(id);
  }
  return (
    <section ref={viewport} className="scene history-scene" aria-labelledby="orders-heading">
      <ScreenHeader onBack={onBack} />
      <div className="screen-content">
        <h1 id="orders-heading" tabIndex={-1}>Мои заказы</h1>
        {history.isPending && <p role="status">Загружаем заказы…</p>}
        {history.isError && <p role="alert">{orderFailure(history.error)}{orders.length > 0 && " Показаны последние загруженные данные."}</p>}
        {history.data && !orders.length && (
          <div className="empty-screen">
            <div className="state-art lunch-art" />
            <h2>Здесь появятся ваши заказы</h2>
            <p>Выберите первый обед в меню.</p>
          </div>
        )}
        {highlighted.length > 0 && (
          <section className="history-today">
            <h2>Сегодня</h2>
            {highlighted.map((order) => (
              <button className="history-feature" key={order.id} data-history-order={order.id} onClick={() => open(order.id)}>
                <span className="history-cover lunch-art">
                  <strong>{order.order_number}</strong>
                  <span className={"status-" + order.status.toLowerCase()}>{STATUS_LABELS[order.status]}</span>
                </span>
                <span className="history-row-main">
                  <strong>
                    {moscowDay(order.slot_start_time) !== today && moscowDate(order.slot_start_time) + " · "}
                    {pickupTime(order.slot_start_time, order.slot_end_time)}
                  </strong>
                  <strong>{money(order.total_amount)}</strong>
                  <ChevronRight size={17} aria-hidden="true" />
                </span>
                <span className="history-composition">{order.fulfillment_type === "DINE_IN" ? "В зале · " : order.fulfillment_type === "TAKEAWAY" ? "С собой · " : ""}{order.items.map((item) => item.name_at_moment).join(", ")}</span>
              </button>
            ))}
          </section>
        )}
        {remaining.length > 0 && (
          <section className="history-earlier">
            {highlighted.length > 0 && <h2>Другие заказы</h2>}
            {remaining.map((order) => (
              <button className="history-row" key={order.id} data-history-order={order.id} onClick={() => open(order.id)}>
                <span className="history-row-main">
                  <strong>{order.order_number}</strong>
                  <span>{money(order.total_amount)}</span>
                  <ChevronRight size={17} aria-hidden="true" />
                </span>
                <small>{order.fulfillment_type === "DINE_IN" ? "В зале · " : order.fulfillment_type === "TAKEAWAY" ? "С собой · " : ""}{moscowDate(order.slot_start_time)} · {pickupTime(order.slot_start_time, order.slot_end_time)} · {STATUS_LABELS[order.status]}</small>
              </button>
            ))}
          </section>
        )}
        <div className="history-actions">
          <button className="text-button" disabled={history.isFetching} onClick={() => void history.refetch()}>
            {history.isError ? "Повторить" : "Обновить историю"}
          </button>
          {history.data && (offset > 0 || history.data.total > 10) && (
            <nav className="order-pagination" aria-label="Страницы истории">
              <button className="text-button" disabled={offset === 0 || history.isFetching}
                onClick={() => setOffset(Math.max(0, offset - 10))}>Назад</button>
              <span>Страница {offset / 10 + 1}</span>
              <button className="text-button" disabled={offset + orders.length >= history.data.total || history.isFetching}
                onClick={() => setOffset(offset + 10)}>Дальше</button>
            </nav>
          )}
        </div>
      </div>
      {history.data && !orders.length && (
        <BottomAction><button className="primary-button" onClick={onMenu}>В меню</button></BottomAction>
      )}
    </section>
  );
}

type OrderViewProps = {
  accountId: string;
  id: string;
  accepted: boolean;
  onMenu: () => void;
};

export function OrderPanel({ onBack, ...order }: OrderViewProps & { onBack: () => void }) {
  return (
    <section className="scene order-scene">
      <OrderTicket {...order} onBack={onBack} />
    </section>
  );
}

const orderStages = [
  { status: "PENDING", label: "Принят" },
  { status: "PREPARING", label: STATUS_LABELS.PREPARING },
  { status: "READY", label: STATUS_LABELS.READY },
  { status: "COMPLETED", label: STATUS_LABELS.COMPLETED },
] as const;

function OrderTicket({ accountId, id, accepted, onMenu, onBack }: OrderViewProps & { onBack?: () => void }) {
  const auth = useAuth(), client = useQueryClient();
  const [busy, setBusy] = useState(false),
    [failure, setFailure] = useState("");
  const [compositionOpen, setCompositionOpen] = useState(false);
  const [confirmCancellation, setConfirmCancellation] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const lock = useRef(false), mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const detail = useQuery({
    queryKey: ["own-orders", accountId, "detail", id],
    queryFn: ({ signal }) => auth.withAccount(accountId, (t) => loadOrder(id, accountId, t, signal)),
    retry: 1,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  });
  async function cancel(order: Order) {
    if (lock.current || auth.busy || !canCancel(order, accountId)) return;
    lock.current = true;
    setBusy(true);
    setFailure("");
    setConfirmCancellation(false);
    try {
      const result = await auth.withAccount(accountId, (t) => cancelOrder(order, accountId, t));
      if (mounted.current)
        client.setQueryData(["own-orders", accountId, "detail", id], result);
    } catch (error) {
      if (mounted.current)
        setFailure(orderFailure(error) + " Обновляем статус перед следующим действием.");
    } finally {
      lock.current = false;
      if (mounted.current) {
        setBusy(false);
        void client.invalidateQueries({ queryKey: ["own-orders", accountId] });
      }
    }
  }
  const order = detail.data;
  const pendingUntil = order?.status === "PENDING" ? Date.parse(order.slot_start_time) : 0;
  useEffect(() => {
    if (pendingUntil <= now) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(2_147_483_647, Math.max(0, pendingUntil - Date.now())));
    return () => window.clearTimeout(timer);
  }, [pendingUntil, now]);
  const canRequestCancel = Boolean(order && canCancel(order, accountId, Math.max(now, Date.now())));
  const cancellationDisabled = busy || auth.busy || detail.isFetching || detail.isError;
  const showAccepted = accepted && order?.status === "PENDING";
  const currentStage = orderStages.findIndex(({ status }) => status === order?.status);
  const title = order
    ? showAccepted ? "Заказ принят"
      : order.status === "COMPLETED" ? "Заказ выдан"
      : order.status === "CANCELLED" ? "Заказ отменён"
      : STATUS_LABELS[order.status]
    : accepted ? "Заказ принят" : "Заказ";
  const guidance = order?.status === "READY" ? "Покажите номер на выдаче"
    : showAccepted ? STATUS_LABELS.PENDING
    : order?.status === "PREPARING" ? "Обед готовят в столовой"
    : order?.status === "CANCELLED" ? "Выдача отменена"
    : order?.status === "COMPLETED" ? "Приятного аппетита!" : "";

  return (
    <article className="order-ticket" aria-label="Талон заказа">
      <div className="photo-banner plane-art order-banner" data-stage={order?.status}>
        {onBack && <ScreenHeader onBack={onBack} />}
        <div className="ticket-heading" aria-live="polite">
          <h1 className={order ? "status-" + order.status.toLowerCase() : undefined}>{title}</h1>
          {order && <p className="order-number">{order.order_number}</p>}
          {guidance && <p className="ticket-guidance">{guidance}</p>}
        </div>
        {currentStage >= 0 && (
          <ol className="order-progress" aria-label="Этапы заказа">
            {orderStages.map(({ status, label }, index) => (
              <li key={status} aria-current={index === currentStage ? "step" : undefined}
                data-complete={index <= currentStage}>
                <span className="sr-only">{label}</span>
              </li>
            ))}
          </ol>
        )}
      </div>
      <div className="screen-content ticket-content">
        <div className="pickup-label">
          <span>{order?.fulfillment_type === "DINE_IN" ? "В зале · Время визита" : order?.fulfillment_type === "TAKEAWAY" ? "С собой · Время выдачи" : "Время выдачи"}</span>
          <button className="text-button" disabled={detail.isFetching || busy}
            onClick={() => void detail.refetch()}>Обновить</button>
        </div>
        {detail.isPending && <p role="status">Проверяем статус…</p>}
        {detail.isError && (
          <p role="alert">{orderFailure(detail.error)}{order && " Показан последний загруженный статус."}</p>
        )}
        {order && (
          <>
            <p className="pickup-time">
              <strong>{pickupTime(order.slot_start_time, order.slot_end_time)}</strong> <span>МСК</span>
            </p>
            <p>{moscowDate(order.slot_start_time)} · {CAMPUS}</p>
            <details className="ticket-composition" onToggle={(event) => setCompositionOpen(event.currentTarget.open)}>
              <summary>
                <span>Состав · {portionLabel(totalPortions(order.items))}</span>
                <strong>{money(order.total_amount)}</strong>
              </summary>
              <ul>
                {order.items.map((item) => (
                  <li key={item.id}>
                    <ReceiptPhoto id={item.menu_item_id} visible={compositionOpen} />
                    <span>{item.name_at_moment}{item.quantity > 1 && <small>{item.quantity} × {money(item.price_at_moment)}</small>}</span>
                    <strong>{money(item.price_at_moment * item.quantity)}</strong>
                  </li>
                ))}
              </ul>
            </details>
            <p className="payment-evidence" role="status">{paymentLabel(order.payment_status)}</p>
            {canRequestCancel && (
              <button className="text-button danger-button cancel-order" disabled={cancellationDisabled}
                onClick={() => setConfirmCancellation(true)}>Отменить заказ</button>
            )}
            {confirmCancellation && canRequestCancel && (
              <Sheet title={"Отменить заказ " + order.order_number + "?"} alert onDismiss={() => setConfirmCancellation(false)}>
                <button className="primary-button" autoFocus onClick={() => setConfirmCancellation(false)}>Оставить заказ</button>
                <button className="text-button danger-button" disabled={cancellationDisabled}
                  onClick={() => void cancel(order)}>Отменить заказ</button>
              </Sheet>
            )}
          </>
        )}
        {failure && <p role="alert" className="order-feedback">{failure}</p>}
      </div>
      <BottomAction><button className="primary-button" onClick={onMenu}>Вернуться в меню</button></BottomAction>
    </article>
  );
}

function ReceiptPhoto({ id, visible }: { id: string; visible: boolean }) {
  const item = useQuery({
    queryKey: ["menu-item", id],
    queryFn: ({ signal }) => loadItem(id, signal),
    enabled: visible,
    staleTime: 30000,
    retry: false,
  });
  return <DishPhoto item={item.data ?? { image_url: null }} />;
}
