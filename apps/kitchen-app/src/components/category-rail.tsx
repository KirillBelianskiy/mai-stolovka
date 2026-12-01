"use client";

import { useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";

export type Category = { id: string; name: string; sort_order: number };

type Props = {
  categories: Category[];
  selected: string;
  setSelected: (id: string) => void;
  editable: boolean;
  busy: boolean;
  saveName: (name: string, category?: Category) => Promise<boolean>;
  remove: (category: Category) => Promise<void>;
  reorder: (categories: Category[]) => Promise<void>;
};

export function CategoryRail({ categories, selected, setSelected, editable, busy, saveName, remove, reorder }: Props) {
  const [draft, setDraft] = useState<string | null>(null);
  const [rename, setRename] = useState<Category>();
  const [grab, setGrab] = useState<string | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pointer = useRef<{ id: number; x: number; y: number; active: boolean } | null>(null);
  const suppressClick = useRef(false);
  const current = categories.find(category => category.id === selected);
  const rail = useRef<HTMLElement>(null);
  useEffect(() => () => clearTimeout(timer.current), []);

  function stop() {
    clearTimeout(timer.current);
    pointer.current = null;
    setGrab(null);
    setTarget(null);
  }

  function drop(id: string, before: string | null) {
    stop();
    const from = categories.findIndex(c => c.id === id);
    const to = categories.findIndex(c => c.id === before);
    if (from === to || from < 0 || to < 0) return;
    const ordered = [...categories];
    ordered.splice(to, 0, ...ordered.splice(from, 1));
    void reorder(ordered);
  }

  return <>
    <nav ref={rail} className="catalog-rail" aria-label="Категории блюд" data-no-swipe>
      {editable && (draft === null
        ? <button type="button" className="rail-plus" disabled={busy} aria-label="Добавить категорию" onClick={() => { setRename(undefined); setDraft(""); }}><Plus size={18}/></button>
        : <form onSubmit={async event => {
          event.preventDefault();
          if (await saveName(draft, rename)) { setDraft(null); setRename(undefined); }
        }}><input autoFocus maxLength={128} required disabled={busy} aria-label="Название категории" placeholder="Название категории" value={draft}
          onChange={e => setDraft(e.target.value)} onKeyDown={e => { if (e.key === "Escape") setDraft(null); }}/>
          <button type="submit" disabled={busy} aria-label="Сохранить категорию">✓</button>
          <button type="button" disabled={busy} aria-label="Отменить ввод" onClick={() => setDraft(null)}>×</button></form>)}
      <button aria-pressed={!selected} type="button" onClick={() => setSelected("")}>Всё меню</button>
      {categories.map(category => <button key={category.id} type="button" data-category={category.id} aria-pressed={selected===category.id}
        data-grabbed={grab===category.id} data-target={target===category.id}
        onClick={() => { if (!suppressClick.current) setSelected(category.id); suppressClick.current=false; }}
        onContextMenu={e => { if(editable) e.preventDefault(); }}
        onPointerDown={e => {
          if (!editable || busy || e.button!==0) return;
          stop(); suppressClick.current=false;
          const el=e.currentTarget, id=e.pointerId;
          pointer.current={id,x:e.clientX,y:e.clientY,active:false};
          timer.current=setTimeout(() => {
            if (pointer.current?.id!==id) return;
            pointer.current.active=true; suppressClick.current=true;
            el.setPointerCapture(id);setGrab(category.id);setTarget(category.id);
          },350);
        }}
        onPointerMove={e => {
          const p=pointer.current;if (!p||p.id!==e.pointerId) return;
          if(!p.active){if(Math.hypot(e.clientX-p.x,e.clientY-p.y)>7)stop();return;}
          const id=document.elementFromPoint(e.clientX,e.clientY)?.closest<HTMLElement>("[data-category]")?.dataset.category;
          if(id)setTarget(id);
          const bounds=rail.current?.getBoundingClientRect();
          if(bounds&&rail.current){if(e.clientX>bounds.right-28)rail.current.scrollLeft+=12;else if(e.clientX<bounds.left+28)rail.current.scrollLeft-=12;}
        }}
        onPointerLeave={()=>{if(!pointer.current?.active)clearTimeout(timer.current);}}
        onPointerUp={e=>{if(pointer.current?.id!==e.pointerId)return;if(pointer.current.active)drop(category.id,target);else stop();}}
        onPointerCancel={stop}
        onKeyDown={e=>{
          if(!editable||busy)return;
          if(e.key===" "&&!grab){e.preventDefault();setGrab(category.id);setTarget(category.id);}
          else if(grab===category.id){
            if(e.key==="Escape"){e.preventDefault();stop();}
            if(e.key==="Enter"){e.preventDefault();drop(category.id,target);}
            if(e.key==="ArrowLeft"||e.key==="ArrowRight"){e.preventDefault();const idx=categories.findIndex(c=>c.id===target)+(e.key==="ArrowLeft"?-1:1);if(categories[idx])setTarget(categories[idx].id);}
          }
        }}>{category.name}</button>)}
    </nav>
    {editable && current && <div className="category-ops"><button disabled={busy} onClick={()=>{setRename(current);setDraft(current.name);}}>Переименовать категорию</button><button disabled={busy} onClick={()=>void remove(current)}>Удалить категорию</button></div>}
    {grab && <span role="status" className="catalog-tip">Переместить на место категории «{categories.find(c=>c.id===target)?.name}»</span>}
  </>;
}
