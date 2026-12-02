"use client";

import { Plus, RefreshCw, Save, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, apiRequest, type StaffSession } from "../lib/kitchen";

const DAYS = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
const TEMPLATE_PATH = "/orders/schedule/templates";

type Window = { opens_at: string; closes_at: string };
type Exception = Window & { max_duration_minutes: number };
type Template = Exception & {
  name: string;
  capacity: number;
  default_duration_minutes: number;
  weekdays: number[];
  enabled: boolean;
  exceptions: Exception[];
};
type SavedTemplate = Template & { id: string };
const NEW_TEMPLATE: Template = {
  name: "", opens_at: "10:00", closes_at: "16:00", weekdays: [1, 2, 3, 4, 5],
  capacity: 30, default_duration_minutes: 30, max_duration_minutes: 60,
  enabled: true, exceptions: [],
};

function minuteOfDay(time: string) {
  const [hour, minute] = time.split(":").map(Number);
  return hour * 60 + minute;
}

function overlaps(a: Window, b: Window) {
  return a.opens_at < b.closes_at && b.opens_at < a.closes_at;
}

function validate(value: Template, others: SavedTemplate[], id?: string): string | undefined {
  if (!value.name.trim()) return "Введите название шаблона.";
  if (!value.weekdays.length) return "Выберите хотя бы один день недели.";
  if (value.opens_at >= value.closes_at) return "Закрытие должно быть позже открытия в тот же день.";
  if (value.default_duration_minutes > value.max_duration_minutes) return "Длительность по умолчанию превышает максимум.";
  if (value.max_duration_minutes > minuteOfDay(value.closes_at) - minuteOfDay(value.opens_at)) return "Максимальный визит должен помещаться в часы работы.";
  for (const [index, exception] of value.exceptions.entries()) {
    if (exception.opens_at >= exception.closes_at || exception.opens_at < value.opens_at || exception.closes_at > value.closes_at)
      return "Особые часы должны находиться внутри времени работы.";
    if (exception.max_duration_minutes >= value.max_duration_minutes)
      return "В особые часы максимум должен быть короче обычного.";
    if (value.exceptions.slice(0, index).some(other => overlaps(other, exception)))
      return "Особые часы пересекаются. Измените время начала или окончания.";
  }
  if (value.enabled && others.some(other => other.enabled && other.id !== id &&
    other.weekdays.some(day => value.weekdays.includes(day)) && overlaps(other, value)))
    return "На эти часы уже включён другой шаблон. Проверьте расписание недели.";
}

function scheduleError(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 403) return "Недостаточно прав для изменения расписания.";
    if (error.status === 409) return "На эти часы уже включён другой шаблон. Обновите расписание.";
    if (error.status === 422) return "Проверьте часы работы, вместимость и длительность визита.";
    if (error.status === 0) return error.message;
  }
  return "Не удалось получить ответ сервера. Обновите расписание и повторите попытку.";
}

export function SchedulePanel({session, onUnauthorized}: {session: StaffSession; onUnauthorized: () => void}) {
  const [templates, setTemplates] = useState<SavedTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");
  const [editor, setEditor] = useState<{id?: string; value: Template} | null>(null);
  const epoch = useRef(0);
  const mutation = useRef(false);
  const load = useCallback(async () => {
    const request = ++epoch.current;
    setLoading(true);
    setError("");
    try {
      const data = await apiRequest<SavedTemplate[]>(TEMPLATE_PATH, session.token);
      if (request === epoch.current) { setTemplates(data); setReady(true); }
    } catch (cause) {
      if (request !== epoch.current) return;
      if (cause instanceof ApiError && cause.status === 401) onUnauthorized();
      setReady(false);
      setError(scheduleError(cause));
    } finally {
      if (request === epoch.current) setLoading(false);
    }
  }, [session.token, onUnauthorized]);
  useEffect(() => { void load(); return () => { epoch.current++; }; }, [load]);
  const blocked = loading || saving || !ready;

  async function save(value: Template, id?: string) {
    if (mutation.current || blocked) return false;
    setFeedback("");
    const problem = validate(value, templates, id);
    if (problem) { setError(problem); return false; }
    setError("");
    setSaving(true);
    mutation.current = true;
    try {
      const saved = await apiRequest<SavedTemplate>(id ? TEMPLATE_PATH + "/" + id : TEMPLATE_PATH, session.token, {
        method: id ? "PUT" : "POST", body: JSON.stringify({...value, name: value.name.trim()}),
      });
      setTemplates(prev => id ? prev.map(template => template.id === id ? saved : template) : [...prev, saved]);
      window.dispatchEvent(new CustomEvent("mai-schedule-changed"));
      setFeedback("Расписание сохранено.");
      return true;
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) onUnauthorized();
      setError(scheduleError(cause));
      return false;
    } finally {
      mutation.current = false;
      setSaving(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (editor && await save(editor.value, editor.id)) setEditor(null);
  }

  function change(patch: Partial<Template>) {
    setEditor(prev => prev && ({...prev, value: {...prev.value, ...patch}}));
    setFeedback("");
    setError("");
  }

  function edit(value: Template, id?: string) {
    setEditor({id, value});
    setError("");
    setFeedback("");
  }
  const value = editor?.value;
  function updateException(index: number, patch: Partial<Exception>) {
    if (!value) return;
    change({exceptions: value.exceptions.map((exception, i) => i === index ? {...exception, ...patch} : exception)});
  }

  return <section className="catalog-work schedule-work">
    <header className="catalog-tools"><h1>Расписание зала</h1>
      <button aria-label="Обновить расписание" disabled={loading || saving} onClick={() => void load()}><RefreshCw size={18}/></button>
    </header>
    {loading && <p role="status">Загружаем расписание…</p>}
    {error && <p className="catalog-notice error" role="alert">{error}</p>}
    {feedback && <p className="catalog-notice" role="status">{feedback}</p>}
    <div className="catalog-columns schedule-columns">
      <section><div className="schedule-heading"><h2>Шаблоны недели</h2>
        <button className="catalog-add" disabled={blocked} onClick={() => edit(NEW_TEMPLATE)}><Plus size={16}/>Добавить шаблон</button></div>
        {ready && !templates.length && <p>Шаблонов пока нет. Добавьте часы работы зала.</p>}
        <div className="schedule-templates">{templates.map(({id, ...template}) =>
          <article key={id} className="schedule-card" data-enabled={template.enabled} data-selected={editor?.id === id}>
            <button className="template-open" disabled={blocked} onClick={() => edit(template, id)}>
              <strong>{template.name}</strong><b>{template.opens_at}–{template.closes_at}</b>
              <small>{DAYS.filter((_, i) => template.weekdays.includes(i + 1)).join(" · ")} · Мест: {template.capacity}</small>
            </button>
            <button type="button" role="switch" aria-checked={template.enabled} aria-label={"Статус шаблона «" + template.name + "»"}
              disabled={blocked || editor?.id === id} onClick={() => void save({...template, enabled: !template.enabled}, id)}>
              <i aria-hidden="true"/>{template.enabled ? "Включён" : "Выключен"}
            </button>
          </article>)}</div>
        {ready && <section aria-label="Предпросмотр недели" className="week-preview"><h2>Неделя · МСК</h2>
          {DAYS.map((day, index) => {
            const active = templates.filter(t => t.enabled && t.weekdays.includes(index + 1)).sort((a,b) => a.opens_at.localeCompare(b.opens_at));
            return <div key={day}><b>{day}</b><span>{active.length ? active.map(t =>
              <span key={t.id}>{t.opens_at}–{t.closes_at} · {t.name}</span>) : "Закрыто"}</span></div>;
          })}
        </section>}
      </section>
      {editor && value ? <form className="catalog-editor" onSubmit={submit}>
        <header><h2>{editor.id ? "Изменить шаблон" : "Новый шаблон"}</h2>
          <button type="button" disabled={saving} aria-label="Закрыть редактор" onClick={() => setEditor(null)}><X size={18}/></button></header>
        <fieldset disabled={blocked}>
          <label>Название<input required maxLength={120} value={value.name} onChange={e => change({name: e.target.value})}/></label>
          <label className="catalog-check"><input type="checkbox" role="switch" checked={value.enabled} onChange={e => change({enabled: e.target.checked})}/>
            {value.enabled ? "Включён для новых заказов" : "Выключен для новых заказов"}</label>
          <fieldset className="schedule-days"><legend>Дни недели</legend>
            {DAYS.map((day, index) => <button key={day} type="button" aria-pressed={value.weekdays.includes(index + 1)} onClick={() =>
              change({weekdays: value.weekdays.includes(index + 1) ? value.weekdays.filter(d => d !== index + 1) : [...value.weekdays, index + 1].sort()})}>{day}</button>)}
          </fieldset>
          <div className="catalog-pair"><label>Открытие (МСК)<input required type="time" value={value.opens_at} onChange={e => change({opens_at:e.target.value})}/></label>
            <label>Закрытие (МСК)<input required type="time" value={value.closes_at} onChange={e => change({closes_at:e.target.value})}/></label></div>
          <label>Мест в зале<input required type="number" min={1} max={2147483647} value={value.capacity || ""} onChange={e => change({capacity:Number(e.target.value)})}/></label>
          <div className="catalog-pair"><label>Обычный визит, мин<input required type="number" min={1} value={value.default_duration_minutes || ""} onChange={e => change({default_duration_minutes:Number(e.target.value)})}/></label>
            <label>Максимум, мин<input required type="number" min={1} value={value.max_duration_minutes || ""} onChange={e => change({max_duration_minutes:Number(e.target.value)})}/></label></div>
          <h3>Особые часы</h3>
          <p>Если визит попадает в эти часы, действует более короткий лимит.</p>
          {value.exceptions.map((ex, index) => <fieldset key={index} className="schedule-exception"><legend>Период {index + 1}</legend>
            <div className="catalog-pair"><label>С (МСК)<input required type="time" value={ex.opens_at} onChange={e => updateException(index,{opens_at:e.target.value})}/></label>
              <label>До (МСК)<input required type="time" value={ex.closes_at} onChange={e => updateException(index,{closes_at:e.target.value})}/></label></div>
            <label>Лимит визита, мин<input required type="number" min={1} value={ex.max_duration_minutes || ""} onChange={e => updateException(index,{max_duration_minutes:Number(e.target.value)})}/></label>
            <button className="catalog-add" type="button" onClick={() => change({exceptions:value.exceptions.filter((_,i) => i !== index)})}><Trash2 size={16}/>Убрать период</button>
          </fieldset>)}
          <button type="button" disabled={value.max_duration_minutes < 2} className="catalog-add" onClick={() => change({exceptions:[...value.exceptions, {
            opens_at:value.opens_at, closes_at:value.closes_at, max_duration_minutes:Math.max(1,Math.floor(value.max_duration_minutes / 2)),
          }]})}><Plus size={16}/>Добавить особые часы</button>
        </fieldset>
        <footer><button type="submit" className="save" disabled={blocked}><Save size={16}/>{saving ? "Сохраняем…" : "Сохранить"}</button></footer>
      </form> : <p className="catalog-prompt">Выберите шаблон, чтобы изменить дни, часы работы или длительность визита.</p>}
    </div>
  </section>;
}
