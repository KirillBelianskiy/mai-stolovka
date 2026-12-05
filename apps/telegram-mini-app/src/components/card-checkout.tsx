"use client";

import { Check, ChevronDown, CreditCard } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Sheet } from "@/components/customer-ui";
import { money } from "@/lib/menu";
import type { SavedCard } from "@/lib/orders";

function CardLabel({ card }: { card?: SavedCard }) {
  return <><CreditCard size={21} aria-hidden="true" />
    <span>{card ? `Карта •••• ${card.last4}` : "Новая карта"}
      {card?.scheme && <>{" "}<small>{card.scheme}</small></>}
    </span></>;
}

export function PaymentFooter({ card, total, disabled, busy, onSelect, onPay }: {
  card?: SavedCard;
  total: number | null;
  disabled: boolean;
  busy: boolean;
  onSelect: () => void;
  onPay: () => void;
}) {
  return <div className="card-payment-footer">
    <div className="card-payment-total">
      <button type="button" className="card-payment-picker" onClick={onSelect}
        aria-haspopup="dialog" aria-label="Способ оплаты" disabled={busy}>
        <CardLabel card={card} /><ChevronDown size={18} aria-hidden="true" />
      </button>
      <div><span>Итого</span><strong>{total === null ? "—" : money(total)}</strong></div>
    </div>
    <button className="primary-button" disabled={disabled || busy} onClick={onPay}>
      {busy ? "Подготавливаем оплату…" : "Оплатить"}
    </button>
  </div>;
}

export function PaymentMethods({ cards, selected, disabled, onSelect, onDismiss, onRemove, onPay }: {
  cards: SavedCard[];
  selected: string | null;
  disabled: boolean;
  onSelect: (id: string | null) => void;
  onDismiss: () => void;
  onRemove: (id: string) => Promise<void>;
  onPay: () => void;
}) {
  const [removing, setRemoving] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  async function remove() {
    if (!removing) return;
    try {
      await onRemove(removing);
      setRemoving(null);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }

  return <Sheet title="Способ оплаты" className="card-payment-sheet" onDismiss={onDismiss}>
    {cards.map((card) => <div className="card-method-row" key={card.id}>
      <button className="card-method-choice" type="button" aria-pressed={selected === card.id}
        onClick={() => onSelect(card.id)}>
        <CardLabel card={card} />{selected === card.id && <Check className="card-method-check" aria-hidden="true" />}
      </button>
    </div>)}
    <div className="card-method-row">
      <button className="card-method-choice" type="button" aria-pressed={selected === null}
        onClick={() => onSelect(null)}>
        <CardLabel />{selected === null && <Check className="card-method-check" aria-hidden="true" />}
      </button>
    </div>
    {selected && !removing && (
      <button type="button" className="text-button" onClick={() => { setRemoving(selected); setFailed(false); }}>
        Удалить выбранную карту
      </button>
    )}
    {removing && <div className="card-remove-confirm">
      <p>Удалить сохранённую карту?</p>
      {failed && <p role="alert">Не удалось удалить карту. Попробуйте ещё раз.</p>}
      <button type="button" className="text-button danger-button" onClick={() => void remove()}>Удалить карту</button>
      <button type="button" className="text-button" onClick={() => setRemoving(null)}>Оставить карту</button>
    </div>}
    <button className="primary-button" disabled={disabled || removing !== null} onClick={onPay}>Оплатить</button>
  </Sheet>;
}

type Widget = {
  on(event: "complete", listener: () => void): void;
  render(container: string): Promise<void>;
  destroy(): void;
};
type WidgetConstructor = new (options: {
  confirmation_token: string;
  customization: { payment_methods: ["bank_card"] };
  error_callback: () => void;
}) => Widget;

const WIDGET_URL = "https://yookassa.ru/checkout-widget/v1/checkout-widget.js";
function loadWidget(): Promise<WidgetConstructor> {
  const browser = window as Window & { YooMoneyCheckoutWidget?: WidgetConstructor };
  if (browser.YooMoneyCheckoutWidget) return Promise.resolve(browser.YooMoneyCheckoutWidget);
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = WIDGET_URL;
    script.async = true;
    script.onload = () => {
      if (browser.YooMoneyCheckoutWidget) resolve(browser.YooMoneyCheckoutWidget);
      else {
        script.remove();
        reject(new Error("YooKassa checkout widget is unavailable"));
      }
    };
    script.onerror = () => {
      script.remove();
      reject(new Error("YooKassa checkout widget could not load"));
    };
    document.head.append(script);
  });
}

export function NewCardSheet({ token, onDismiss }: {
  token: string;
  onDismiss: () => void;
}) {
  const [stage, setStage] = useState<"loading" | "ready" | "failed">("loading");
  const dismiss = useRef(onDismiss);
  useEffect(() => { dismiss.current = onDismiss; }, [onDismiss]);
  useEffect(() => {
    let removed = false;
    let widget: Widget | null = null;
    const fail = () => { if (!removed) setStage("failed"); };
    void loadWidget().then(async (CheckoutWidget) => {
      if (removed) return;
      widget = new CheckoutWidget({
        confirmation_token: token,
        customization: { payment_methods: ["bank_card"] },
        error_callback: fail,
      });
      widget.on("complete", () => { if (!removed) dismiss.current(); });
      await widget.render("yookassa-checkout-form");
      if (!removed) setStage((current) => current === "loading" ? "ready" : current);
    }).catch(fail);
    return () => {
      removed = true;
      widget?.destroy();
    };
  }, [token]);
  return <Sheet title="Новая карта" className="card-payment-sheet" onDismiss={onDismiss}>
    <p>Сохранение карты для следующих заказов можно выбрать в форме ЮKassa. Удалить карту можно в способах оплаты.</p>
    {stage === "loading" && <p role="status">Загружаем форму оплаты…</p>}
    {stage === "failed" && <>
      <p role="alert">Не удалось открыть форму ЮKassa.</p>
      <button className="primary-button" onClick={onDismiss}>Вернуться к оплате</button>
    </>}
    <div id="yookassa-checkout-form" />
  </Sheet>;
}
