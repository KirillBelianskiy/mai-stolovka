"use client";

import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/components/auth-provider";
import { telegramInvoiceOpener } from "@/components/telegram-chrome";
import { Sheet, moscowDate } from "@/components/customer-ui";
import { money } from "@/lib/menu";
import { createTopup, loadTopup, loadTopups } from "@/lib/orders";

type InvoiceResult = "paid" | "cancelled" | "failed" | "pending";
type InvoiceClient = { openInvoice?: (url: string, result: (status: InvoiceResult) => void) => void };

export function WalletTopup({ accountId, active, disabled }: {
  accountId: string; active: boolean; disabled: boolean;
}) {
  const auth = useAuth();
  const cache = useQueryClient();
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState("300");
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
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
    queryFn: ({ signal }) => auth.withAccount(accountId, (token) => loadTopup(token, watch!.id, signal)),
    enabled: watch !== null,
    retry: false,
    refetchInterval: (query) => watch && query.state.data?.status !== "PAID" && Date.now() < watch.until ? 1500 : false,
  });
  useEffect(() => {
    if (status.data?.status !== "PAID" || !watch) return;
    void cache.invalidateQueries({ queryKey: ["own-orders", accountId, "wallet"] });
    void cache.invalidateQueries({ queryKey: ["own-orders", accountId, "topups"] });
    setWatch(null);
    setFeedback("Тестовый платёж подтверждён. Демобаланс обновлён.");
  }, [accountId, cache, watch, status.data?.status]);

  const valid = /^[0-9]+$/.test(amount) && Number(amount) >= 100 && Number(amount) <= 5000;

  async function pay() {
    if (!valid || submitting.current) return;
    const openInvoice = telegramInvoiceOpener();
    if (!openInvoice) {
      setFeedback("Откройте приложение в Telegram, чтобы перейти к тестовой оплате.");
      return;
    }
    submitting.current = true;
    setBusy(true);
    setFeedback("");
    try {
      const minor = Number(amount) * 100;
      const current = attempt.current?.amount === minor
        ? attempt.current : { amount: minor, key: crypto.randomUUID() };
      attempt.current = current;
      const invoice = await auth.withAccount(accountId, (token) => createTopup(token, minor, current.key));
      void cache.invalidateQueries({ queryKey: historyKey });
      if (invoice.status === "PAID") {
        setWatch({ id: invoice.id, until: Date.now() + 30_000 });
        attempt.current = null;
        return;
      }
      if (!invoice.invoice_url) throw new Error("Missing invoice");
      const result = await openInvoice(invoice.invoice_url);
      attempt.current = null;
      if (result === "paid" || result === "pending") {
        setWatch({ id: invoice.id, until: Date.now() + 30_000 });
        setFeedback("Ждём подтверждения платежа от сервера.");
      } else {
        setFeedback(result === "cancelled" ? "Форма оплаты закрыта." : "Форма Telegram сообщила об ошибке оплаты.");
      }
      void cache.invalidateQueries({ queryKey: historyKey });
    } catch {
      setFeedback("Не удалось открыть счёт. Повторите попытку или проверьте историю.");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return <>
    <button className="text-button" type="button" disabled={disabled} onClick={() => setOpen(true)}>Пополнить</button>
    {active && open && (
      <Sheet title="Пополнить демобаланс" onDismiss={() => { if (!busy) setOpen(false); }}>
        <p>Тестовая оплата PayMaster. Реальные деньги не списываются.</p>
        <div className="booking-suggestions" role="group" aria-label="Быстрый выбор суммы">
          {[100, 300, 500, 1000].map((value) =>
            <button type="button" key={value} disabled={busy} aria-pressed={amount === String(value)}
              onClick={() => setAmount(String(value))}>{value} ₽</button>)}
        </div>
        <label>Сумма в рублях
          <input inputMode="numeric" type="number" min={100} max={5000} step={1} value={amount}
            disabled={busy} onChange={(event) => setAmount(event.target.value)} />
        </label>
        <button type="button" className="primary-button" disabled={disabled || busy || !valid}
          onClick={() => void pay()}>{busy ? "Открываем счёт…" : "Перейти к тестовой оплате"}</button>
        {feedback && <p role="status">{feedback}</p>}
        {watch && <button className="text-button" type="button" onClick={() => void status.refetch()}>
          Проверить подтверждение
        </button>}
        <h3>История пополнений</h3>
        {history.isPending && <p>Загружаем историю…</p>}
        {history.isError && <button className="text-button" onClick={() => void history.refetch()}>Повторить загрузку истории</button>}
        {history.data?.length === 0 && <p>На этой странице пополнений нет.</p>}
        {(history.data?.length ?? 0) > 0 && <ul className="checkout-dishes">
          {history.data?.map((item) => <li key={item.id}>
            <span>{moscowDate(item.created_at)} · {item.status === "PAID" ? "Зачислено" : "Без подтверждения"}</span>
            <strong>{money(item.amount)}</strong>
          </li>)}
        </ul>}
        {offset > 0 && <button className="text-button" onClick={() => setOffset(offset - 20)}>Назад</button>}
        {history.data?.length === 20 && <button className="text-button" onClick={() => setOffset(offset + 20)}>Ещё</button>}
      </Sheet>
    )}
  </>;
}
