"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/components/auth-provider";
import { Sheet, moscowDate } from "@/components/customer-ui";
import { telegramInvoiceOpener } from "@/components/telegram-chrome";
import { money } from "@/lib/menu";
import {
  createTopup, loadTopup, loadTopups, OrderApiError, resumeTopup,
  type InvoiceState, type Topup,
} from "@/lib/orders";

const labels: Record<InvoiceState, string> = {
  UNISSUED: "Счёт не создан",
  OPEN: "Требуется оплата",
  CONFIRMING: "Ждём подтверждения",
  EXPIRED: "Срок счёта истёк",
  PAID: "Зачислено",
};
const invoiceErrors: Record<string, string> = {
  TELEGRAM_INVOICE_UNREACHABLE: "Сервер временно не может связаться с Telegram. Повторите позже в истории пополнений.",
  TELEGRAM_INVOICE_REJECTED: "Telegram отклонил тестовый счёт. Попросите администратора проверить настройки PayMaster TEST.",
  TELEGRAM_ACCOUNT_REQUIRED: "Для оплаты войдите через Telegram.",
  INVOICE_EXPIRED: "Срок счёта истёк. Создайте новый счёт.",
  TEST_PAYMENTS_DISABLED: "Тестовые пополнения сейчас отключены.",
};

type Notice = { text: string; tone: "error" | "info" | "success" };

export function WalletTopup({ accountId, active, disabled }: {
  accountId: string; active: boolean; disabled: boolean;
}) {
  const auth = useAuth();
  const cache = useQueryClient();
  const fieldId = useId();
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState("300");
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [watch, setWatch] = useState<{ id: string; until: number } | null>(null);
  const attempt = useRef<{ amount: number; key: string } | null>(null);
  const submitting = useRef(false);
  const historyKey = ["own-orders", accountId, "topups"];
  const history = useQuery({
    queryKey: [...historyKey, offset],
    queryFn: ({ signal }) => auth.withAccount(accountId, (token) => loadTopups(token, offset, signal)),
    enabled: active && open,
  });
  const status = useQuery({
    queryKey: ["own-orders", accountId, "topup", watch?.id],
    queryFn: ({ signal }) => {
      if (!watch) throw new Error("No payment to check");
      return auth.withAccount(accountId, (token) => loadTopup(token, watch.id, signal));
    },
    enabled: watch !== null,
    retry: false,
    refetchInterval: (query) => watch && query.state.data?.status !== "PAID" && Date.now() < watch.until ? 1500 : false,
  });
  useEffect(() => {
    if (status.data?.status !== "PAID" || !watch) return;
    void cache.invalidateQueries({ queryKey: ["own-orders", accountId, "wallet"] });
    void cache.invalidateQueries({ queryKey: ["own-orders", accountId, "topups"] });
    setWatch(null);
    setNotice({ tone: "success", text: "Тестовый платёж подтверждён. Демобаланс обновлён." });
  }, [accountId, cache, watch, status.data?.status]);

  const minor = Number(amount) * 100;
  const valid = /^\d+$/.test(amount) && minor >= 10000 && minor <= 500000;

  function follow(id: string) {
    setWatch({ id, until: Date.now() + 30_000 });
    setNotice({ tone: "info", text: "Ждём подтверждения платежа от сервера." });
  }

  async function pay(previous?: Topup) {
    if ((!previous && !valid) || disabled || submitting.current) return;
    const openInvoice = telegramInvoiceOpener();
    if (!openInvoice) {
      setNotice({ tone: "error", text: "Откройте Mini App в актуальной версии Telegram." });
      return;
    }
    submitting.current = true;
    setBusy(true);
    setNotice(null);
    if (!previous) setOffset(0);
    try {
      const invoice = await auth.withAccount(accountId, (token) => {
        if (previous) return resumeTopup(token, previous.id);
        const current = attempt.current?.amount === minor
          ? attempt.current : { amount: minor, key: crypto.randomUUID() };
        attempt.current = current;
        return createTopup(token, minor, current.key);
      });
      if (!previous || attempt.current?.amount === previous.amount) attempt.current = null;
      if (invoice.invoice_state === "PAID" || invoice.invoice_state === "CONFIRMING") {
        follow(invoice.id);
        return;
      }
      if (!invoice.invoice_url) throw new Error("Missing invoice");
      try {
        const result = await openInvoice(invoice.invoice_url);
        if (result === "paid" || result === "pending") {
          follow(invoice.id);
        } else {
          setNotice(result === "cancelled"
            ? { tone: "info", text: "Форма оплаты закрыта." }
            : { tone: "error", text: "Telegram сообщил об ошибке. Повторите оплату из истории." });
        }
      } catch {
        setNotice({ tone: "error", text: "Не удалось открыть форму Telegram. Счёт доступен в истории." });
      }
    } catch (error) {
      const code = error instanceof OrderApiError ? error.code : null;
      if (!previous && code === "INVOICE_EXPIRED") attempt.current = null;
      setNotice({
        tone: "error",
        text: (code && invoiceErrors[code]) || "Не удалось получить счёт. Попробуйте ещё раз.",
      });
    } finally {
      submitting.current = false;
      setBusy(false);
      // Discard a history read started before this invoice was written.
      void cache.cancelQueries({ queryKey: historyKey })
        .then(() => cache.invalidateQueries({ queryKey: historyKey }));
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void pay();
  }

  return <>
    <button className="wallet-topup-trigger" type="button" disabled={disabled}
      onClick={() => setOpen(true)}>Пополнить</button>
    {active && open && (
      <Sheet className="wallet-sheet" title="Пополнить демобаланс" onDismiss={() => setOpen(false)}>
        <p className="wallet-test-note"><strong>Тестовая оплата PayMaster</strong>
          <span>Реальные деньги не списываются.</span></p>
        <form className="wallet-topup-form" onSubmit={submit}>
          <div className="wallet-presets" role="group" aria-label="Быстрый выбор суммы">
            {[100, 300, 500, 1000].map((value) =>
              <button key={value} type="button" disabled={busy} aria-pressed={amount === String(value)}
                onClick={() => setAmount(String(value))}>{money(value * 100)}</button>)}
          </div>
          <label htmlFor={fieldId}>Сумма пополнения</label>
          <div className="wallet-amount-field">
            <input id={fieldId} type="text" inputMode="numeric" pattern="[0-9]+" maxLength={4}
              value={amount} disabled={busy} aria-describedby={fieldId + "-range"}
              aria-invalid={amount !== "" && !valid}
              onChange={(event) => setAmount(event.target.value)} />
            <span aria-hidden="true">₽</span>
          </div>
          <p className="wallet-range" id={fieldId + "-range"}>От 100 до 5 000 ₽</p>
          <button type="submit" className="primary-button wallet-pay" disabled={disabled || busy || !valid}>
            {busy ? "Открываем счёт…" : valid ? "Открыть счёт · " + money(minor) : "Открыть счёт"}
          </button>
        </form>
        {notice && <p className="wallet-notice" data-tone={notice.tone}
          role={notice.tone === "error" ? "alert" : "status"}>{notice.text}</p>}
        {watch && <button className="text-button" type="button" disabled={status.isFetching}
          onClick={() => void status.refetch()}>Проверить подтверждение</button>}
        <section className="wallet-history" aria-label="История пополнений">
          <h3>История пополнений</h3>
          {history.isPending && <p role="status">Загружаем историю…</p>}
          {history.isError && <button type="button" className="text-button"
            onClick={() => void history.refetch()}>Повторить загрузку истории</button>}
          {history.data?.length === 0 && <p>Пополнений пока нет.</p>}
          {!!history.data?.length && <ul>
            {history.data.map((item) => <li key={item.id}>
              <div className="wallet-history-summary">
                <div>
                  <strong data-status={item.invoice_state}>{labels[item.invoice_state]}</strong>
                  <time dateTime={item.created_at}>{moscowDate(item.created_at)}</time>
                </div>
                <strong>{money(item.amount)}</strong>
              </div>
              {(item.invoice_state === "UNISSUED" || item.invoice_state === "OPEN") &&
                <button type="button" className="text-button" disabled={disabled || busy}
                  onClick={() => void pay(item)}>
                  {item.invoice_state === "UNISSUED" ? "Повторить выпуск счёта" : "Открыть счёт"}
                </button>}
              {item.invoice_state === "CONFIRMING" && <button type="button" className="text-button"
                onClick={() => follow(item.id)}>Проверить счёт</button>}
            </li>)}
          </ul>}
          {(offset > 0 || history.data?.length === 20) && <div className="wallet-history-pages">
            {offset > 0 && <button type="button" className="text-button" onClick={() => setOffset(offset - 20)}>
              Назад
            </button>}
            {history.data?.length === 20 && <button type="button" className="text-button" onClick={() => setOffset(offset + 20)}>
              Ещё
            </button>}
          </div>}
        </section>
      </Sheet>
    )}
  </>;
}
