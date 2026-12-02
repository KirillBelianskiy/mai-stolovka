"use client";

import { useEffect, useState } from "react";
import { apiRequest, ApiError, type StaffSession } from "../lib/kitchen";
import "./occupancy-card.css";

type Occupancy = {
  date: string;
  current_minute: number;
  closing_minute: number;
  points: { minute: number; capacity: number | null; reserved: number }[];
};

function time(value: number) {
  return [Math.floor(value / 60), value % 60].map(part => String(part).padStart(2, "0")).join(":");
}

export function OccupancyCard({ session, onUnauthorized }: {
  session: StaffSession;
  onUnauthorized: () => void;
}) {
  const [data, setData] = useState<Occupancy>();
  const [minute, setMinute] = useState<number | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let controller: AbortController;
    const refresh = () => {
      controller?.abort();
      const request = new AbortController();
      controller = request;
      void apiRequest<Occupancy>("/orders/schedule/occupancy", session.token, { signal: request.signal })
        .then(next => {
          if (!request.signal.aborted) {
            setData(next);
            setMinute(value => value == null || value < next.current_minute || value > next.closing_minute
              ? null : value);
            setError(false);
          }
        }).catch(cause => {
          if (request.signal.aborted) return;
          if (cause instanceof ApiError && cause.status === 401) onUnauthorized();
          setError(true);
        });
    };
    refresh();
    const timer = window.setInterval(refresh, 30_000);
    window.addEventListener("focus", refresh);
    window.addEventListener("mai-schedule-changed", refresh);
    return () => {
      controller?.abort();
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("mai-schedule-changed", refresh);
    };
  }, [session.token, onUnauthorized]);
  const selected = minute ?? data?.current_minute ?? 0;
  const point = data?.points.findLast(entry => entry.minute <= selected);
  const range = data && data.current_minute < data.closing_minute;
  const image = !point?.reserved ? "empty" :
    point.capacity && point.reserved >= point.capacity ? "full" : "partial";
  return (
    <section className="hall-occupancy" aria-labelledby="hall-occupancy-title">
      <img src={`/design/intervals/${image}.webp`} alt="" />
      <div>
        <h2 id="hall-occupancy-title">Заполненность столовой</h2>
        {error && <p role="status">Не удалось обновить брони{data ? " · последние данные" : ""}</p>}
        {!data && !error && <p role="status">Загружаем брони…</p>}
        {data && point && <>
          <strong>{time(selected)} МСК</strong>
          <p>{point.capacity === null
            ? (point.reserved ? `Вне расписания · забронировано мест: ${point.reserved}` : "Вне расписания")
            : `Забронировано ${point.reserved} из ${point.capacity} мест`}</p>
          {range && <>
            <input aria-label="Время заполненности" aria-valuetext={`${time(selected)} МСК`}
              type="range" min={data.current_minute} max={data.closing_minute}
              value={selected} onChange={event => setMinute(Number(event.currentTarget.value))}/>
            <div className="hall-occupancy-times">
              <span>Сейчас · {time(data.current_minute)}</span>
              <span>Закрытие · {time(data.closing_minute)}</span>
            </div>
          </>}
        </>}
      </div>
    </section>
  );
}
