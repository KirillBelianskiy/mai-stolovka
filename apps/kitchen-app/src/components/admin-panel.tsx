"use client";

import { Plus, RefreshCw, Save, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import {
  apiRequest,
  ApiError,
  type StaffSession,
} from "../lib/kitchen";

import { CategoryRail, type Category } from "./category-rail";
import "./catalog.css";
type MenuItem = {
  id: string;
  category_id: string;
  name: string;
  description: string | null;
  price: number;
  image_url: string | null;
  remaining_quantity?: number | null;
  menu_image_url?: string | null;
  detail_image_url?: string | null;
  is_available: boolean;
};
type TimeSlot = {
  id: string;
  start_time: string;
  end_time: string;
  capacity: number;
  current_orders: number;
};
type Notice = { kind: "error" | "success"; text: string };
type AdminData = { categories: Category[]; items: MenuItem[]; slots: TimeSlot[] };
type MenuItemForm = {
  category_id: string;
  name: string;
  description: string;
  price: string;
  is_available: boolean;
};
type SlotForm = { date: string; start: string; end: string; capacity: string };

const EMPTY_ITEM: MenuItemForm = {
  category_id: "",
  name: "",
  description: "",
  price: "",
  is_available: true,
};

function moscowDate(value: string): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(value));
}

function moscowTime(value: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Moscow",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

function formatMoscow(value: string): string {
  return new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Europe/Moscow",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

function nextWeekday(): string {
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const moscow = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(tomorrow);
  const [year, month, day] = moscow.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  while (date.getUTCDay() === 0 || date.getUTCDay() === 6) {
    date.setUTCDate(date.getUTCDate() + 1);
  }
  return [date.getUTCFullYear(), String(date.getUTCMonth() + 1).padStart(2, "0"), String(date.getUTCDate()).padStart(2, "0")].join("-");
}

function isWeekday(date: string): boolean {
  const [year, month, day] = date.split("-").map(Number);
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return weekday !== 0 && weekday !== 6;
}

function toMoscowIso(date: string, time: string): string {
  return new Date(`${date}T${time}:00+03:00`).toISOString();
}

function toKopecks(value: string): number {
  const normalized = value.trim().replace(",", ".");
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) {
    throw new Error("Укажите цену в рублях, например 125 или 125,50.");
  }
  const [rubles, kopecks = ""] = normalized.split(".");
  const amount = Number(rubles) * 100 + Number(kopecks.padEnd(2, "0"));
  if (!Number.isSafeInteger(amount) || amount > 2_147_483_647) {
    throw new Error("Цена превышает допустимое значение.");
  }
  return amount;
}

function responseMessage(error: unknown): string {
  if (error instanceof ApiError && error.status === 403) {
    return "Недостаточно прав для этого действия.";
  }
  if (error instanceof ApiError && error.status === 409) {
    return `${error.message} Обновите данные и проверьте связанные заказы.`;
  }
  return error instanceof Error ? error.message : "Не удалось выполнить действие.";
}

function displayPrice(kopecks: number): string {
  return new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB" }).format(kopecks / 100);
}

export function AdminPanel({
  session,
  section,
  onUnauthorized,
}: {
  session: StaffSession;
  section: "menu" | "intervals";
  onUnauthorized: () => void;
}) {
  const [data, setData] = useState<AdminData>({ categories: [], items: [], slots: [] });
  const [notice, setNotice] = useState<Notice | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const admin = session.user.role === "ADMIN";
  const allowed = admin || (session.user.role === "CASHIER" && section === "menu");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [itemOpen, setItemOpen] = useState(false);
  const [slotOpen, setSlotOpen] = useState(false);
  const [slotDay, setSlotDay] = useState(() => moscowDate(new Date().toISOString()));
  const [now, setNow] = useState(() => Date.now());
  const loadEpoch = useRef(0);
  const mutation = useRef(false);
  const [itemForm, setItemForm] = useState<MenuItemForm>(EMPTY_ITEM);
  const [editingItem, setEditingItem] = useState<string | null>(null);
  const [portions, setPortions] = useState("");
  const [portionsEdited, setPortionsEdited] = useState(false);
  const [photoInputRevision, setPhotoInputRevision] = useState(0);
  const itemBeingEdited = data.items.find((item) => item.id === editingItem);
  const [slotForm, setSlotForm] = useState<SlotForm>({
    date: nextWeekday(),
    start: "11:00",
    end: "11:30",
    capacity: "30",
  });
  const [editingSlot, setEditingSlot] = useState<string | null>(null);

  const load = useCallback(async (): Promise<boolean> => {
    if (!allowed) return false;
    const epoch = ++loadEpoch.current;
    setLoading(true);
    try {
      if (section === "menu") {
        const categories = await apiRequest<Category[]>("/menu/categories", session.token);
        const items: MenuItem[] = [];
        const route = admin ? "/menu/admin/items" : "/menu/staff/items";
        for (;;) {
          const page = await apiRequest<{items: MenuItem[]; total: number}>(route + "?limit=100&offset=" + items.length, session.token);
          items.push(...page.items);
          if (!page.items.length || items.length >= page.total || page.items.length < 100) break;
        }
        if (epoch === loadEpoch.current) setData(old => ({...old, categories, items}));
      } else {
        const slots: TimeSlot[] = [];
        for (;;) {
          const page = await apiRequest<TimeSlot[]>("/orders/slots?include_past=true&limit=100&offset=" + slots.length, session.token);
          slots.push(...page);
          if (page.length < 100) break;
        }
        if (epoch === loadEpoch.current) setData(old => ({...old, slots}));
      }
      if (epoch === loadEpoch.current) setNotice(null);
      return true;
    } catch (error) {
      if (epoch !== loadEpoch.current) return false;
      if (error instanceof ApiError && error.status === 401) onUnauthorized();
      setNotice({ kind: "error", text: responseMessage(error) });
      return false;
    } finally {
      if (epoch === loadEpoch.current) setLoading(false);
    }
  }, [admin, allowed, section, onUnauthorized, session.token]);

  useEffect(() => { void load(); return () => { loadEpoch.current++; }; }, [load]);
  useEffect(() => {
    if(section !== "intervals") return;
    const timer = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(timer);
  }, [section]);

  if (!allowed) return <div role="alert">Недостаточно прав для этого раздела.</div>;

  async function refreshAfter(action: () => Promise<unknown>, success: string): Promise<boolean> {
    if (mutation.current) return false;
    mutation.current = true;
    setBusy(true);
    setNotice(null);
    try {
      await action();
      if (!(await load())) return false;
      setNotice({ kind: "success", text: success });
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onUnauthorized();
      setNotice({ kind: "error", text: responseMessage(error) });
      return false;
    } finally {
      mutation.current = false;
      setBusy(false);
    }
  }

  async function saveCategory(raw: string, category?: Category) {
    const name = raw.trim();
    if (!name || data.categories.some(c => c.id !== category?.id && c.name.toLocaleLowerCase() === name.toLocaleLowerCase()) || name.toLocaleLowerCase() === "всё меню") {
      setNotice({kind:"error",text:"Введите уникальное название категории."}); return false;
    }
    const sort_order = category?.sort_order ?? Math.max(-1, ...data.categories.map(c => c.sort_order)) + 1;
    return refreshAfter(async () => {
      const saved = await apiRequest<Category>(category ? "/menu/categories/" + category.id : "/menu/categories", session.token,
        {method:category ? "PUT" : "POST",body:JSON.stringify({name,sort_order})});
      setCategoryFilter(saved.id);
    },category ? "Категория обновлена." : "Категория создана.");
  }

  async function reorder(ordered: Category[]) {
    await refreshAfter(async () => {
      try {
        for (const [index,c] of ordered.entries()) {
          if (c.sort_order !== index) await apiRequest("/menu/categories/" + c.id,session.token,
            {method:"PUT",body:JSON.stringify({name:c.name,sort_order:index})});
        }
      } catch (error) { await load(); throw error; }
    },"Порядок сохранён.");
  }
  async function removeCategory(category: Category) {
    if (!window.confirm(`Удалить категорию «${category.name}»?`)) return;
    const removed = await refreshAfter(
      () => apiRequest(`/menu/categories/${category.id}`, session.token, { method: "DELETE" }),
      "Категория удалена.",
    );
    if (removed) setCategoryFilter("");
  }

  async function saveItem(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    try {
      const price = admin ? toKopecks(itemForm.price) : 0;
      if (!itemForm.category_id) throw new Error("Выберите категорию.");
      const inputs = new FormData(event.currentTarget);
      const body = new FormData();
      for (const name of ["menu_photo", "detail_photo"]) {
        const photo = inputs.get(name);
        if (!(photo instanceof File) || !photo.name) {
          if (!editingItem) throw new Error("Выберите оба фото блюда.");
          continue;
        }
        if (!photo.size) throw new Error("Выбранный файл пуст.");
        if (photo.size > 5 * 1024 * 1024) throw new Error("Размер одного фото должен быть не больше 5 МБ.");
        body.set(name, photo);
      }
      const quantity = portions.trim() === "" ? null : Number(portions);
      if (quantity !== null && (!Number.isInteger(quantity) || quantity < 0 || quantity > 2147483647)) {
        throw new Error("Укажите целое количество порций от 0 до 2147483647.");
      }
      const metadata = {
        category_id: itemForm.category_id,
        name: itemForm.name.trim(),
        description: itemForm.description.trim() || null,
        price,
        is_available: itemForm.is_available,
      };
      if (admin) body.set("item_json", JSON.stringify(metadata));
      await refreshAfter(
        async () => {
          let id = editingItem;
          if (!id) {
            // Publish a limited dish only after its opening count has been saved.
            if (quantity !== null) body.set("item_json", JSON.stringify({ ...metadata, is_available: false }));
            const created = await apiRequest<MenuItem>("/menu/admin/items/upload", session.token, { method: "POST", body });
            id = created.id;
            setEditingItem(id);
            if (quantity === null) { setPhotoInputRevision(r => r+1); return; }
            body.delete("menu_photo");
            body.delete("detail_photo");
            body.set("item_json", JSON.stringify(metadata));
          }
          let inventorySaved = false;
          if (portionsEdited) {
            await apiRequest("/orders/inventory/" + id, session.token, {
              method: "PUT", body: JSON.stringify({ remaining_quantity: quantity }),
            });
            inventorySaved = true;
            setPortionsEdited(false);
          }
          try {
            if(admin) await apiRequest("/menu/admin/items/" + id + "/upload", session.token, { method: "PUT", body });
            else if(body.has("menu_photo") || body.has("detail_photo")) {
              await apiRequest("/menu/staff/items/" + id + "/photos", session.token, {method:"PUT",body});
            }
          } catch(error) {
            if (inventorySaved && !(error instanceof ApiError && error.status===401)) {
              await load();
              throw new Error("Остаток сохранён. Остальные изменения не сохранены. " + responseMessage(error));
            }
            throw error;
          }
          setPhotoInputRevision(revision => revision+1);
        },
        editingItem ? "Блюдо обновлено." : "Блюдо создано.",
      );
    } catch (error) {
      setNotice({ kind: "error", text: responseMessage(error) });
    }
  }

  function resetItem() {
    setPortions("");
    setPortionsEdited(false);
    setItemForm(EMPTY_ITEM);
    setEditingItem(null);
    setPhotoInputRevision((revision) => revision + 1);
  }

  function editItem(item: MenuItem) {
    setPortions(String(item.remaining_quantity ?? ""));
    setPortionsEdited(false);
    setEditingItem(item.id);
    setItemOpen(true);
    setPhotoInputRevision((revision) => revision + 1);
    setItemForm({
      category_id: item.category_id,
      name: item.name,
      description: item.description ?? "",
      price: `${Math.floor(item.price / 100)}.${String(item.price % 100).padStart(2, "0")}`,
      is_available: item.is_available,
    });

  }

  async function removeItem(item: MenuItem) {
    if (!window.confirm(`Удалить блюдо «${item.name}»? Заказы с историей блюда защищены сервером.`)) return;
    await refreshAfter(
      () => apiRequest(`/menu/items/${item.id}`, session.token, { method: "DELETE" }),
      "Блюдо удалено.",
    );
  }

  async function saveSlot(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    try {
      if (!isWeekday(slotForm.date)) throw new Error("Столовая работает по будням в часовом поясе Europe/Moscow.");
      const start_time = toMoscowIso(slotForm.date, slotForm.start);
      const end_time = toMoscowIso(slotForm.date, slotForm.end);
      const original = data.slots.find(s => s.id === editingSlot);
      const changeTime = !original || moscowDate(original.start_time)!==slotForm.date || moscowTime(original.start_time)!==slotForm.start || moscowTime(original.end_time)!==slotForm.end;
      if (changeTime && new Date(start_time).getTime() <= Date.now()) throw new Error("Начало слота должно быть в будущем.");
      if (new Date(start_time).getTime() >= new Date(end_time).getTime()) {
        throw new Error("Окончание слота должно быть позже начала.");
      }
      const capacity = Number(slotForm.capacity);
      if (!Number.isInteger(capacity) || capacity < 1 || capacity > 2_147_483_647) {
        throw new Error("Вместимость должна быть положительным целым числом.");
      }
      const currentOrders = data.slots.find((slot) => slot.id === editingSlot)?.current_orders ?? 0;
      if (capacity < currentOrders) throw new Error("Вместимость не может быть меньше числа существующих заказов.");
      const body = JSON.stringify({ start_time: !changeTime && original ? original.start_time : start_time, end_time: !changeTime && original ? original.end_time : end_time, capacity });
      const path = editingSlot ? `/orders/slots/${editingSlot}` : "/orders/slots";
      const saved = await refreshAfter(
        () => apiRequest(path, session.token, { method: editingSlot ? "PUT" : "POST", body }),
        editingSlot ? "Слот обновлён." : "Слот создан.",
      );
      if (!saved) return;
      setEditingSlot(null);
      setSlotDay(slotForm.date);
      setSlotOpen(false);
    } catch (error) {
      setNotice({ kind: "error", text: responseMessage(error) });
    }
  }

  function editSlot(slot: TimeSlot) {
    setSlotOpen(true);
    setEditingSlot(slot.id);
    setSlotForm({
      date: moscowDate(slot.start_time),
      start: moscowTime(slot.start_time),
      end: moscowTime(slot.end_time),
      capacity: String(slot.capacity),
    });

  }

  async function removeSlot(slot: TimeSlot) {
    if (slot.current_orders > 0) {
      setNotice({ kind: "error", text: "В слоте есть заказы. Сервер запрещает его удаление." });
      return;
    }
    if (!window.confirm(`Удалить слот ${formatMoscow(slot.start_time)}?`)) return;
    await refreshAfter(
      () => apiRequest(`/orders/slots/${slot.id}`, session.token, { method: "DELETE" }),
      "Слот удалён.",
    );
  }

  const filtered = data.items.filter(item => !categoryFilter || item.category_id === categoryFilter);
  const daySlots = data.slots.filter(slot => moscowDate(slot.start_time) === slotDay);
  const selectedSlot = data.slots.find(slot => slot.id === editingSlot);
  const reserved = selectedSlot?.current_orders ?? 0;
  const invalidCapacity = slotForm.capacity.trim() !== "" && Number(slotForm.capacity) < Math.max(1,reserved);
  const blocked = loading || busy;
  return <section className="catalog-work">
    <header className="catalog-tools"><h1>{section==="menu" ? "Меню" : "Интервалы выдачи"}</h1>
      <button type="button" disabled={blocked} aria-label="Обновить данные" onClick={()=>void load()}><RefreshCw size={18}/></button>
    </header>
    {notice && <p className={'catalog-notice '+notice.kind} role={notice.kind==="error"?"alert":"status"}>{notice.text}
      <button aria-label="Скрыть сообщение" onClick={()=>setNotice(null)}><X size={16}/></button></p>}
    {loading && <p role="status">Обновляем данные…</p>}
    {section==="menu" ? <div className="catalog-columns">
      <section><CategoryRail categories={data.categories} editable={admin} busy={blocked} selected={categoryFilter} setSelected={setCategoryFilter}
        saveName={saveCategory} remove={removeCategory} reorder={reorder}/>
        {admin && <button disabled={blocked} className="catalog-add" onClick={()=>{resetItem();setItemForm({...EMPTY_ITEM,category_id:categoryFilter || data.categories[0]?.id || ""});setItemOpen(true);}}><Plus size={16}/> Добавить блюдо</button>}
        <div className="catalog-grid">{filtered.map(item=><button key={item.id} type="button" className="dish-tile" aria-pressed={item.id===editingItem} disabled={busy} onClick={()=>editItem(item)}>
          <span className="tile-img">{item.menu_image_url || item.image_url ? <img src={item.menu_image_url || item.image_url || undefined} alt="" loading="lazy"/> : <span>Без фото</span>}</span>
          <strong>{item.name}</strong><span className="tile-foot"><span>{displayPrice(item.price)}</span><small>{!item.is_available?"Скрыто":item.remaining_quantity===0?"Закончилось":item.remaining_quantity==null?"Без ограничения":item.remaining_quantity+" порц."}</small></span>
        </button>)}</div>
        {!loading && !notice?.kind && !filtered.length && <p>В этой категории пока нет блюд.</p>}
      </section>
      {itemOpen ? <form className="catalog-editor" onSubmit={saveItem}>
        <header><h2>{editingItem ? itemForm.name : "Новое блюдо"}</h2><button type="button" aria-label="Закрыть редактор блюда" disabled={busy} onClick={()=>{setItemOpen(false);resetItem();}}><X size={18}/></button></header>
        <fieldset disabled={busy}>
        {admin ? <><label>Название<input maxLength={256} required value={itemForm.name} onChange={e=>setItemForm({...itemForm,name:e.target.value})}/></label>
          <div className="catalog-pair"><label>Категория<select required value={itemForm.category_id} onChange={e=>setItemForm({...itemForm,category_id:e.target.value})}><option value="">Выберите категорию</option>{data.categories.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
          <label>Цена, ₽<input inputMode="decimal" required value={itemForm.price} onChange={e=>setItemForm({...itemForm,price:e.target.value})}/></label></div></> :
          <p>{data.categories.find(c=>c.id===itemForm.category_id)?.name} · {displayPrice(itemBeingEdited?.price ?? 0)}</p>}
        <label>Остаток порций<input type="number" min="0" max="2147483647" step="1" placeholder="Без ограничения" value={portions} onChange={e=>{setPortions(e.target.value);setPortionsEdited(true);}}/></label>
        <div className="catalog-photos" key={photoInputRevision}>
          <DishFileField name="menu_photo" label="Фото для меню" current={itemBeingEdited?.menu_image_url ?? itemBeingEdited?.image_url} required={!editingItem}/>
          <DishFileField name="detail_photo" label="Фото для карточки" current={itemBeingEdited?.detail_image_url} required={!editingItem}/>
        </div>
        {admin ? <><label>Описание<textarea maxLength={10000} rows={2} value={itemForm.description} onChange={e=>setItemForm({...itemForm,description:e.target.value})}/></label>
          <label className="catalog-check"><input type="checkbox" checked={itemForm.is_available} onChange={e=>setItemForm({...itemForm,is_available:e.target.checked})}/>Доступно покупателям</label></> :
          itemForm.description && <p>{itemForm.description}</p>}
        </fieldset><footer>
        {admin && itemBeingEdited && <button type="button" disabled={blocked} onClick={async()=>{await removeItem(itemBeingEdited);}}><Trash2 size={16}/> Удалить блюдо</button>}
        <button type="submit" className="save" disabled={blocked || !data.categories.length}><Save size={16}/>Сохранить</button></footer>
      </form> : <div className="catalog-prompt">Выберите блюдо для редактирования</div>}
    </div> : <div className="catalog-columns slot-columns"><section>
      <div className="slot-tools"><label>Расписание · МСК<input type="date" required value={slotDay} onChange={e=>{if(e.target.value){setSlotDay(e.target.value);setSlotOpen(false);}}}/></label>
        <button className="catalog-add" disabled={blocked} onClick={()=>{setEditingSlot(null);setSlotOpen(true);setSlotForm({date:slotDay,start:"11:00",end:"11:30",capacity:"30"});}}><Plus size={16}/>Добавить интервал</button></div>
      <div className="catalog-grid">{daySlots.map(slot=>{
        const full=slot.current_orders>=slot.capacity, art=full?"full":slot.current_orders?"partial":"empty";
        const start=Date.parse(slot.start_time),end=Date.parse(slot.end_time);
        return <button className="slot-tile" key={slot.id} aria-pressed={editingSlot===slot.id && slotOpen} disabled={busy} onClick={()=>editSlot(slot)}>
          <img alt="" src={'/design/intervals/'+art+'.webp'}/>
          <span className="tile-foot"><strong>{moscowTime(slot.start_time)}–{moscowTime(slot.end_time)}</strong><small>{full?"Заполнен":slot.current_orders?"Есть места":"Свободен"}</small></span>
          <span>{full||!slot.current_orders ? slot.current_orders+" из "+slot.capacity+" заказов" : "Осталось "+(slot.capacity-slot.current_orders)+" из "+slot.capacity}{now>=end?" · Завершён":now>=start?" · Сейчас":""}</span>
          <progress aria-label="Загрузка интервала" max={slot.capacity} value={slot.current_orders}/></button>;
      })}</div>
      {!loading && notice?.kind!=="error" && !daySlots.length && <p>На этот день интервалов пока нет.</p>}
    </section>{slotOpen ? <form className="catalog-editor" onSubmit={saveSlot}>
      <header><h2>{editingSlot?"Интервал":"Новый интервал"}</h2><button type="button" aria-label="Закрыть интервал" disabled={busy} onClick={()=>setSlotOpen(false)}><X size={18}/></button></header>
      <fieldset disabled={busy}><label>Дата (МСК)<input required type="date" disabled={reserved>0} value={slotForm.date} onChange={e=>setSlotForm({...slotForm,date:e.target.value})}/></label>
      <div className="catalog-pair">{(["start","end"] as const).map(k=><label key={k}>{k==="start"?"Начало (МСК)":"Окончание (МСК)"}<input required type="time" disabled={reserved>0} value={slotForm[k]} onChange={e=>setSlotForm({...slotForm,[k]:e.target.value})}/></label>)}</div>
      <label>Вместимость, заказов<input required type="number" min={Math.max(1,reserved)} max="2147483647" aria-invalid={invalidCapacity} value={slotForm.capacity} onChange={e=>setSlotForm({...slotForm,capacity:e.target.value})}/></label>
      {invalidCapacity && <p role="alert">Минимум {Math.max(1,reserved)}. Уже заказано: {reserved}.</p>}
      {reserved>0 && <p>Заказов на интервал: {reserved}. Время и удаление заблокированы.</p>}
      </fieldset><footer>{selectedSlot && <button type="button" disabled={blocked||reserved>0} onClick={()=>void removeSlot(selectedSlot)}><Trash2 size={16}/>Удалить интервал</button>}
      <button className="save" type="submit" disabled={blocked || invalidCapacity}><Save size={16}/>Сохранить</button></footer>
    </form> : <div className="catalog-prompt">Выберите интервал в расписании</div>}</div>}
  </section>;
}

function DishFileField({name,label,current,required}:{name:string;label:string;current?:string|null;required:boolean}) {
  const [file,setFile]=useState<File>();
  const [preview,setPreview]=useState("");
  useEffect(()=>{
    if(!file){setPreview("");return;}
    const url=URL.createObjectURL(file);
    setPreview(url);
    return ()=>URL.revokeObjectURL(url);
  },[file]);
  return <label className={'dish-upload '+(name==="detail_photo"?"portrait":"shelf")}>{label}
    <span className="upload-preview">{(preview||current)?<img src={preview||current||undefined} alt={label}/>:<span>Добавить фото</span>}</span>
    <span className="upload-action">{preview||current?"Заменить фото":"Выбрать файл"}</span>
    <input aria-label={label} type="file" required={required} accept="image/jpeg,image/png,image/webp" name={name} onChange={e=>setFile(e.target.files?.[0])}/>
  </label>;
}
