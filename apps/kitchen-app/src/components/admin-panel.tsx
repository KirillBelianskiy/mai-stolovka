"use client";

import { Plus, RefreshCw, Save, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import {
  apiRequest,
  ApiError,
  type StaffSession,
} from "../lib/kitchen";

import { CategoryRail, type Category } from "./category-rail";
import { OccupancyCard } from "./occupancy-card";
import { SchedulePanel } from "./schedule-panel";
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
type Notice = { kind: "error" | "success"; text: string };
type AdminData = { categories: Category[]; items: MenuItem[] };
type MenuItemForm = {
  category_id: string;
  name: string;
  description: string;
  price: string;
  is_available: boolean;
};
const EMPTY_ITEM: MenuItemForm = {
  category_id: "",
  name: "",
  description: "",
  price: "",
  is_available: true,
};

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
  if (section === "intervals") {
    return session.user.role === "ADMIN"
      ? <><OccupancyCard session={session} onUnauthorized={onUnauthorized} /><SchedulePanel session={session} onUnauthorized={onUnauthorized} /></>
      : <div role="alert">Недостаточно прав для этого раздела.</div>;
  }
  return <MenuPanel session={session} onUnauthorized={onUnauthorized} />;
}

function MenuPanel({session, onUnauthorized}: {session: StaffSession; onUnauthorized: () => void}) {
  const [data, setData] = useState<AdminData>({ categories: [], items: [] });
  const [notice, setNotice] = useState<Notice | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const admin = session.user.role === "ADMIN";
  const allowed = admin || session.user.role === "CASHIER";
  const [categoryFilter, setCategoryFilter] = useState("");
  const [itemOpen, setItemOpen] = useState(false);
  const loadEpoch = useRef(0);
  const mutation = useRef(false);
  const [itemForm, setItemForm] = useState<MenuItemForm>(EMPTY_ITEM);
  const [editingItem, setEditingItem] = useState<string | null>(null);
  const [portions, setPortions] = useState("");
  const [portionsEdited, setPortionsEdited] = useState(false);
  const [photoInputRevision, setPhotoInputRevision] = useState(0);
  const itemBeingEdited = data.items.find((item) => item.id === editingItem);
  const load = useCallback(async (): Promise<boolean> => {
    if (!allowed) return false;
    const epoch = ++loadEpoch.current;
    setLoading(true);
    try {
      const categories = await apiRequest<Category[]>("/menu/categories", session.token);
      const items: MenuItem[] = [];
      const route = admin ? "/menu/admin/items" : "/menu/staff/items";
      for (;;) {
        const page = await apiRequest<{items: MenuItem[]; total: number}>(route + "?limit=100&offset=" + items.length, session.token);
        items.push(...page.items);
        if (!page.items.length || items.length >= page.total || page.items.length < 100) break;
      }
      if (epoch === loadEpoch.current) setData(old => ({...old, categories, items}));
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
  }, [admin, allowed, onUnauthorized, session.token]);

  useEffect(() => { void load(); return () => { loadEpoch.current++; }; }, [load]);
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

  const filtered = data.items.filter(item => !categoryFilter || item.category_id === categoryFilter);
  const blocked = loading || busy;
  return <section className="catalog-work">
    <header className="catalog-tools"><h1>Меню</h1>
      <button type="button" disabled={blocked} aria-label="Обновить данные" onClick={()=>void load()}><RefreshCw size={18}/></button>
    </header>
    {notice && <p className={'catalog-notice '+notice.kind} role={notice.kind==="error"?"alert":"status"}>{notice.text}
      <button aria-label="Скрыть сообщение" onClick={()=>setNotice(null)}><X size={16}/></button></p>}
    {loading && <p role="status">Обновляем данные…</p>}
    <div className="catalog-columns">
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
    </div>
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
