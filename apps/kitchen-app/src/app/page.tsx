"use client";

import {
  AlertCircle,
  ArrowRight,
  Check,
  ChefHat,
  LogOut,
  RefreshCw,
  BookOpen,
  Clock,
  UserRound,
  Search,
  X,
  PackageCheck,


} from "lucide-react";
import {
  useCallback,
  useEffect,

  useRef,
  useState,
  type FormEvent,
} from "react";

import { CancelDialog } from "../components/cancel-dialog";
import { AdminPanel } from "../components/admin-panel";
import {
  apiRequest,
  ApiError,
  canCancel,
  isStaffRole,
  nextStatus,
  queueStatuses,
  type LoginResponse,
  type Order,
  type OrderPage,
  type OrderStatus,
  type StaffRole,
  type StaffSession,
  type UserProfile,
} from "../lib/kitchen";
import { createQueueRefresh, startKitchenRealtime } from "../lib/realtime";

import "./pickup.css";

const SESSION_KEY = "mai-food-kitchen-session";
const STATUS_LABELS: Record<OrderStatus, string> = {
  PENDING: "Ожидает",
  PREPARING: "Готовится",
  READY: "Готов к выдаче",
  COMPLETED: "Выдан",
  CANCELLED: "Отменён",
};
const ROLE_LABELS: Record<StaffRole, string> = {
  CLIENT: "Клиент",
  COOK: "Повар",
  CASHIER: "Кассир",
  ADMIN: "Администратор",
};

function formatTime(value: string, includeDate = false): string {
  return new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Europe/Moscow",
    ...(includeDate ? { day: "numeric", month: "short" } : {}),
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

function bookingLabel(order: Order): string {
  const start = order.start_time ?? order.slot_start_time;
  const end = order.end_time ?? order.slot_end_time;
  const time = start ? formatTime(start, true) : "Время уточняется";
  if (order.fulfillment_type === "TAKEAWAY") return "С собой · " + time;
  const interval = end ? time + "–" + formatTime(end) : time;
  return order.fulfillment_type === "DINE_IN" ? "В зале · " + interval : interval;
}

function formatMoney(kopecks: number): string {
  return new Intl.NumberFormat("ru-RU", {
    style: "currency",
    currency: "RUB",
    maximumFractionDigits: 2,
  }).format(kopecks / 100);
}

function messageFor(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "Не удалось выполнить действие. Попробуйте ещё раз.";
}

function LoginPanel({
  message,
  onLogin,
}: {
  message: string;
  onLogin: (session: StaffSession) => void;
}) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setSubmitting(true);
    try {
      const result = await apiRequest<LoginResponse>(
        "/users/auth/staff",
        undefined,
        {
          method: "POST",
          body: JSON.stringify({ username, password }),
        },
      );
      if (!isStaffRole(result.user.role)) {
        throw new Error("Вход в рабочее место доступен только сотрудникам.");
      }
      const session = {
        token: result.access_token,
        expiresAt: Date.now() + result.expires_in * 1000,
        user: result.user,
      };
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
      onLogin(session);
    } catch (caught) {
      setError(messageFor(caught));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="login-shell">
      <section className="login-card" aria-labelledby="login-title">
        <div className="brand-mark">
          <img src="/mai-eda-logo.svg" width="42" height="42" alt="" />
        </div>
        <p className="eyebrow">МАИ · СТОЛОВАЯ</p>
        <h1 id="login-title">Вход для сотрудников</h1>
        <p className="login-description">
          Войдите с учётной записью, выданной администратором.
        </p>
        {message && (
          <p className="session-message" role="status">
            {message}
          </p>
        )}
        <form className="login-form" onSubmit={submit}>
          <label htmlFor="username">Логин</label>
          <input
            autoComplete="username"
            id="username"
            onChange={(event) => setUsername(event.target.value)}
            required
            value={username}
          />
          <label htmlFor="password">Пароль</label>
          <input
            autoComplete="current-password"
            id="password"
            onChange={(event) => setPassword(event.target.value)}
            required
            type="password"
            value={password}
          />
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <button
            className="primary-button login-submit"
            disabled={submitting}
            type="submit"
          >
            {submitting ? "Проверяем…" : "Войти"}
            {!submitting && <ArrowRight size={17} />}
          </button>
        </form>
        <p className="login-footnote">
          Сеанс действует ограниченное время и хранится только в этой вкладке.
        </p>
      </section>
    </main>
  );
}

export default function Home() {
  const activeToken = useRef<string | null>(null);
  const queueRefresh = useRef<ReturnType<typeof createQueueRefresh> | null>(null);
  const mutation = useRef<symbol | null>(null);
  const [cancelCandidate, setCancelCandidate] = useState<Order | null>(null);
  const [session, setSession] = useState<StaffSession | null>(null);
  const [booting, setBooting] = useState(true);
  const [orders, setOrders] = useState<Order[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [selected, setSelected] = useState<Order | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [section, setSection] = useState<"pickup" | "menu" | "intervals">("pickup");
  const [lastCatalogSection, setLastCatalogSection] = useState<"menu" | "intervals" | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | OrderStatus>("all");
  const [fresh, setFresh] = useState(false);
  const [live, setLive] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const profile = useRef<HTMLDialogElement>(null);
  const swipe = useRef<{x:number; y:number} | null>(null);
  const tiles = useRef(new Map<string, HTMLButtonElement>());

  const signOut = useCallback((reason = "") => {
    activeToken.current = null;
    queueRefresh.current?.stop();
    setLoading(false);
    mutation.current = null;
    sessionStorage.removeItem(SESSION_KEY);
    setSession(null);
    setCancelCandidate(null);
    setBusyId(null);
    setTotal(0);
    setLastUpdated(null);
    setNotice("");
    setOrders([]);
    setFresh(false);
    setLive(false);
    setSection("pickup");
    setLastCatalogSection(null);
    setQuery("");
    setFilter("all");
    setProfileOpen(false);
    setSelected(null);
    setError(reason);
  }, []);
  const handleAdminUnauthorized = useCallback(() => {
    if (activeToken.current === session?.token) {
      signOut("Срок входа истёк. Войдите снова, чтобы продолжить работу.");
    }
  }, [signOut, session?.token]);

  const fetchQueue = useCallback(
    async (activeSession: StaffSession, quiet: boolean, signal: AbortSignal) => {
      const isCurrent = () =>
        activeToken.current === activeSession.token &&
        !signal.aborted;
      if (!isCurrent()) return;
      if (!quiet) setLoading(true);
      setError("");
      try {
        const params = new URLSearchParams();
        for (const status of queueStatuses(activeSession.user.role))
          params.append("status", status);
        params.set("limit", "100");
        const result = await apiRequest<OrderPage>(
          `/orders/?${params.toString()}`,
          activeSession.token,
          { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) },
        );
        if (!isCurrent()) return;
        setOrders(result.items);
        setFresh(true);
        setTotal(result.total);
        setLastUpdated(new Date());
      } catch (caught) {
        if (!isCurrent()) return;
        setFresh(false);
        if (caught instanceof ApiError && caught.status === 401) {
          signOut("Срок входа истёк. Войдите снова, чтобы продолжить работу.");
        } else if (caught instanceof ApiError && caught.status === 403) {
          signOut(
            "Эта учётная запись больше не имеет доступа к рабочему месту.",
          );
        } else {
          setError(messageFor(caught));
        }
      } finally {
        if (isCurrent()) setLoading(false);
      }
    },
    [signOut],
  );

  useEffect(() => {
    let active = true;
    async function restore() {
      let restored = false;
      try {
        const raw = sessionStorage.getItem(SESSION_KEY);
        if (!raw) return;
        const stored = JSON.parse(raw) as Pick<
          StaffSession,
          "token" | "expiresAt"
        >;
        if (!stored.token || stored.expiresAt <= Date.now()) {
          sessionStorage.removeItem(SESSION_KEY);
          return;
        }
        const user = await apiRequest<UserProfile>("/users/me", stored.token);
        if (active && isStaffRole(user.role)) {
          activeToken.current = stored.token;
          setSession({ ...stored, user });
          restored = true;
          return;
        }
      } catch {
        // Stale or invalid browser sessions return to the staff login form.
      } finally {
        if (active) {
          if (!restored) sessionStorage.removeItem(SESSION_KEY);
          setBooting(false);
        }
      }
    }
    void restore();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!session) return;
    const remaining = session.expiresAt - Date.now();
    if (remaining <= 0) {
      signOut("Срок входа истёк. Войдите снова.");
      return;
    }
    const timer = window.setTimeout(
      () =>
        signOut("Срок входа истёк. Войдите снова, чтобы продолжить работу."),
      remaining,
    );
    return () => window.clearTimeout(timer);
  }, [session, signOut]);

  useEffect(() => {
    if (!session) return;
    const lifetime = new AbortController();
    const refresh = createQueueRefresh((quiet) => fetchQueue(session, quiet, lifetime.signal));
    queueRefresh.current = refresh;
    const stopRealtime = startKitchenRealtime({
      token: session.token,
      onConnectionChange: setLive,
      refresh: (quiet) => void refresh.request(quiet),
      onUnauthorized: (code) => {
        if (activeToken.current !== session.token) return;
        signOut(
          code === 4403
            ? "Эта учётная запись больше не имеет доступа к рабочему месту."
            : "Срок входа истёк. Войдите снова, чтобы продолжить работу.",
        );
      },
    });
    return () => {
      stopRealtime();
      refresh.stop();
      lifetime.abort();
      queueRefresh.current = null;
    };
  }, [session, fetchQueue, signOut]);

  async function updateStatus(order: Order, status: OrderStatus) {
    if (!session || !fresh || mutation.current) return;
    const operation = Symbol("staff-order-action");
    mutation.current = operation;
    const token = session.token;
    const isCurrent = () => activeToken.current === token;
    setCancelCandidate(null);
    setBusyId(order.id);
    setNotice("");
    try {
      await apiRequest<Order>(`/orders/${order.id}/status`, session.token, {
        method: "PATCH",
        body: JSON.stringify({ status, expected_version: order.version }),
      });
      if (!isCurrent()) return;
      setNotice(
        `${order.order_number}: ${STATUS_LABELS[status].toLowerCase()}.`,
      );
      await queueRefresh.current?.request(true);
    } catch (caught) {
      if (!isCurrent()) return;
      if (caught instanceof ApiError && caught.status === 401) {
        signOut("Срок входа истёк. Войдите снова, чтобы продолжить работу.");
      } else if (caught instanceof ApiError && caught.status === 409) {
        await queueRefresh.current?.request(true);
        if (!isCurrent()) return;
        setNotice(
          "Заказ уже изменился. Очередь обновлена — проверьте текущий статус и повторите действие.",
        );
      } else {
        setFresh(false);
        setNotice(messageFor(caught));
        await queueRefresh.current?.request(true);
      }
    } finally {
      if (mutation.current === operation) mutation.current = null;
      if (isCurrent()) setBusyId(null);
    }
  }

  async function cancelOrder(order: Order) {
    if (!session || !fresh || mutation.current) return;
    const operation = Symbol("staff-order-action");
    mutation.current = operation;
    const token = session.token;
    const isCurrent = () => activeToken.current === token;
    setCancelCandidate(null);
    setBusyId(order.id);
    setNotice("");
    try {
      await apiRequest<Order>(`/orders/${order.id}/cancel`, session.token, {
        method: "POST",
        body: JSON.stringify({ expected_version: order.version }),
      });
      if (!isCurrent()) return;
      setNotice(`${order.order_number} отменён.`);
      await queueRefresh.current?.request(true);
    } catch (caught) {
      if (!isCurrent()) return;
      if (caught instanceof ApiError && caught.status === 401) {
        signOut("Срок входа истёк. Войдите снова, чтобы продолжить работу.");
      } else if (caught instanceof ApiError && caught.status === 409) {
        await queueRefresh.current?.request(true);
        if (!isCurrent()) return;
        setNotice(
          "Статус заказа изменился. Очередь обновлена — проверьте заказ перед повтором.",
        );
      } else {
        setFresh(false);
        setNotice(messageFor(caught));
        await queueRefresh.current?.request(true);
      }
    } finally {
      if (mutation.current === operation) mutation.current = null;
      if (isCurrent()) setBusyId(null);
    }
  }

  function login(newSession: StaffSession) {
    activeToken.current = newSession.token;
    setSection("pickup");
    setError("");
    setNotice("");
    setSession(newSession);
  }

  if (booting) {
    return (
      <main className="loading-screen" aria-live="polite">
        Проверяем сессию…
      </main>
    );
  }
  if (!session) return <LoginPanel message={error} onLogin={login} />;

  const role = session.user.role;
  const destinations = [
    { id: "pickup", label: "Выдача", icon: PackageCheck },
    { id: "menu", label: "Меню", icon: BookOpen },
    { id: "intervals", label: "Интервалы", icon: Clock },
  ] as const;
  type Section = typeof destinations[number]["id"];
  const allowed = (id: Section) => id === "pickup" || role === "ADMIN" || (id === "menu" && role === "CASHIER");
  function navigate(id: Section) {
    if (!allowed(id)) return;
    setSection(id);
    if (id !== "pickup") setLastCatalogSection(id);
  }
  const filters = [
    ["all", "Все заказы"], ["PENDING", "Ожидают обработки"],
    ["PREPARING", "В работе"], ["READY", "Готовы к выдаче"],
  ] as const;
  const shown = orders.filter(order =>
    (filter === "all" || order.status === filter) &&
    order.order_number.toLowerCase().includes(query.trim().toLowerCase())
  ).sort((a, b) => pickupStart(a) - pickupStart(b) || a.order_number.localeCompare(b.order_number, undefined, { numeric: true }));
  const focused = orders.find(order => order.id === selected?.id);
  const action = focused && nextStatus(focused, role);
  function closeTicket() {
    if (selected) tiles.current.get(selected.id)?.focus();
    setSelected(null);
  }
  return (
    <main className="counter" onTouchStart={event => {
      const target = event.target as Element;
      swipe.current = event.touches.length === 1 && (target.closest(".counter-tabs") || !target.closest("button,input,select,textarea,a,[data-no-swipe],dialog,form,[draggable=true]"))
        ? {x:event.touches[0].clientX,y:event.touches[0].clientY} : null;
    }} onTouchCancel={() => { swipe.current=null; }} onTouchEnd={event => {
      const start=swipe.current; swipe.current=null;
      if (!start || event.touches.length) return;
      const dx=event.changedTouches[0].clientX-start.x, dy=event.changedTouches[0].clientY-start.y;
      if (Math.abs(dx)<65 || Math.abs(dx)<2*Math.abs(dy)) return;
      const tabs=destinations.filter(tab=>allowed(tab.id));
      const next=tabs[tabs.findIndex(tab=>tab.id===section)+(dx<0?1:-1)];
      if (next) navigate(next.id);
    }}>
      <header className="counter-brand"><img src="/mai-eda-logo.svg" width="36" height="36" alt="МАИ.Еда" /><span>Ледокол</span>
        <small role="status">{!fresh ? (lastUpdated ? "Данные устарели" : "Подключение…") : live ? "На связи" : "Восстанавливаем связь"}</small>
        <button aria-label="Профиль сотрудника" aria-expanded={profileOpen} onClick={()=>{setProfileOpen(true);profile.current?.showModal();}}><UserRound size={20}/></button>
      </header>
      <dialog ref={profile} className="counter-profile" onClose={()=>setProfileOpen(false)} aria-labelledby="profile-title">
        <button aria-label="Закрыть профиль" onClick={()=>profile.current?.close()}><X/></button>
        <h2 id="profile-title">{session.user.full_name}</h2><p>{ROLE_LABELS[role]}</p>
        <p>{role==="COOK" ? "Приготовление заказов" : role==="CASHIER" ? "Выдача заказов, остатки и фотографии блюд" : "Заказы, меню и интервалы выдачи"}</p>
        <button onClick={()=>signOut()}><LogOut size={16}/> Выйти</button>
      </dialog>
      <nav className="counter-tabs" aria-label="Разделы рабочего места">
        {destinations.map(({id,label,icon:Icon})=><button key={id} disabled={!allowed(id)} aria-current={section===id?"page":undefined} onClick={()=>navigate(id)}><Icon size={19}/>{label}</button>)}
      </nav>
      {lastCatalogSection && <div hidden={section==="pickup"}><AdminPanel section={lastCatalogSection} session={session} onUnauthorized={handleAdminUnauthorized}/></div>}
      <section hidden={section!=="pickup"}>
        <div className="counter-tools"><div><h1>{role==="COOK" ? "Заказы в работе" : role==="CASHIER" ? "Готовы к выдаче" : "Заказы"}</h1>
          <span>{lastUpdated ? "Обновлено в "+formatTime(lastUpdated.toISOString())+" МСК" : "Время московское"}</span></div>
          <label><Search size={16}/><input type="search" aria-label="Поиск по номеру заказа" placeholder="Номер заказа" value={query} onChange={e=>setQuery(e.target.value)}/></label>
          <button disabled={loading} aria-label="Обновить очередь" onClick={()=>void queueRefresh.current?.request()}><RefreshCw size={17}/></button>
        </div>
        {role !== "CASHIER" && <div className="order-filters" role="group" aria-label="Статус заказа">
          {filters.filter(([value]) => role === "ADMIN" || value !== "READY").map(([value, label]) => (
            <button type="button" key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</button>
          ))}
        </div>}
        {error && <div className="counter-warning" role="alert"><AlertCircle size={18}/>{error}<button onClick={()=>void queueRefresh.current?.request()}>Повторить</button></div>}
        {notice && <p className="counter-notice" role="status">{notice}</p>}
        <div className="pickup-layout" data-detail={Boolean(selected)}>
          <section className="pickup-board" aria-label="Очередь заказов">
            {shown.map(order=><button className="pickup-tile" key={order.id} ref={node=>{if(node) tiles.current.set(order.id,node);else tiles.current.delete(order.id);}} aria-pressed={selected?.id===order.id} onClick={()=>setSelected(order)}>
              <OrderArt status={order.status}/><strong>{order.order_number}</strong><div><span>{STATUS_LABELS[order.status]}</span><time>{bookingLabel(order)}</time></div>
            </button>)}
            {!shown.length && <p role="status">{error ? "Очередь недоступна" : !lastUpdated || loading ? "Загружаем очередь…" : query ? "Заказ с таким номером не найден." : "Нет заказов в этом разделе."}</p>}
            {total>orders.length && <p>Показано {orders.length} из {total} заказов.</p>}
          </section>
          {selected && <section className="pickup-detail" aria-label="Рабочая карточка">
            <header><b>Состав заказа</b><button aria-label="Закрыть заказ" onClick={closeTicket}><X size={18}/></button></header>
            {focused ? <>
              <OrderArt status={focused.status}/><span>{STATUS_LABELS[focused.status]}</span><h2>{focused.order_number}</h2>
              <p>{bookingLabel(focused)} МСК</p>
              <ul>{focused.items.map(item=><li key={item.id}><DishThumb key={item.menu_item_id} id={item.menu_item_id} token={session.token}/><b>{item.name_at_moment}</b><small>{item.quantity} ×</small><strong>{formatMoney(item.price_at_moment*item.quantity)}</strong></li>)}</ul>
              <p>{focused.payment_status==="DEMO_PAID" ? "Оплачено с демонстрационного баланса" : focused.payment_status==="DEMO_REFUNDED" ? "Демонстрационные средства возвращены" : focused.payment_status==="NOT_REQUIRED" ? "Оплата не требуется" : "Данные об оплате не получены"}</p>
              <footer><div>Итого <strong>{formatMoney(focused.total_amount)}</strong></div>
              {action && <button className="counter-primary" disabled={!fresh||busyId!==null} onClick={()=>void updateStatus(focused,action)}><Check size={18}/>{busyId===focused.id?"Сохраняем…":action==="PREPARING"?"Начать приготовление":action==="READY"?"Отметить готовым":"Подтвердить выдачу"}</button>}
              {canCancel(focused,role)&&<button disabled={!fresh||busyId!==null} onClick={()=>setCancelCandidate(focused)}>Отменить заказ</button>}</footer>
            </> : <><h2>{selected.order_number}</h2><p>Заказ больше не находится в этой очереди.</p><button onClick={closeTicket}>Вернуться к заказам</button></>}
          </section>}
        </div>
      </section>
      {cancelCandidate && <CancelDialog number={cancelCandidate.order_number} busy={busyId!==null} onDismiss={()=>setCancelCandidate(null)} onConfirm={()=>void cancelOrder(cancelCandidate)}/>}
    </main>
  );
}

function OrderArt({status}:{status:OrderStatus}) {
  return <img className="order-art" src={"/design/order-"+status.toLowerCase()+".webp"} alt="" loading="lazy"/>;
}

function DishThumb({id,token}:{id:string;token:string}) {
  const [url,setUrl]=useState("/design/plate.svg");
  useEffect(()=>{
    const controller=new AbortController();
    apiRequest<{menu_image_url?:string;image_url?:string}>("/menu/items/"+encodeURIComponent(id),token,{signal:controller.signal})
      .then(item=>{
        const src=item.menu_image_url || item.image_url;
        if(!controller.signal.aborted && src && /^(\/api\/v1\/menu\/photos\/|https?:\/\/)/i.test(src)) setUrl(src);
      }).catch(()=>{});
    return ()=>controller.abort();
  },[id,token]);
  return <img src={url} alt="" referrerPolicy="no-referrer" onError={()=>setUrl("/design/plate.svg")}/>;
}

function pickupStart(order: Order) {
  const time = order.start_time ?? order.slot_start_time;
  const timestamp = time ? Date.parse(time) : NaN;
  return Number.isFinite(timestamp) ? timestamp : Infinity;
}
