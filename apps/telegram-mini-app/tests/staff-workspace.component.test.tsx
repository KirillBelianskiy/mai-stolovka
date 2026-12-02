import { afterEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import Home from "../../kitchen-app/src/app/page";

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

test.each(["COOK", "CASHIER", "ADMIN"])("workspace respects %s access", async role => {
  const user = { id: "staff", role, full_name: "Анна", username: "anna" };
  sessionStorage.setItem("mai-food-kitchen-session", JSON.stringify({
    token: "test", expiresAt: Date.now() + 60000,
  }));
  vi.stubGlobal("WebSocket", class { constructor() { throw Error("offline"); } });
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (input: string) => {
    requests.push(input);
    const body = input.endsWith("/users/me") ? user :
      input.endsWith("/categories") ? [{id:"soup",name:"Супы",sort_order:0}] :
      input.includes("/schedule/templates") ? [] :
      input.includes("/schedule/occupancy") ? {date:"2026-12-02",current_minute:600,closing_minute:600,points:[]} :
      input.includes("/items?") ? { items:[{id:"b",name:"Борщ",price:15000,category_id:"soup",remaining_quantity:12,is_available:true}], total:1 } :
      {items:[],total:0};
    return new Response(JSON.stringify(body));
  });
  render(<Home/>);
  const menu = await screen.findByRole<HTMLButtonElement>("button", {name:"Меню"});
  const slots = screen.getByRole<HTMLButtonElement>("button", {name:"Интервалы"});
  expect(menu.disabled).toBe(role === "COOK");
  expect(slots.disabled).toBe(role !== "ADMIN");
  if (role !== "COOK") {
    fireEvent.click(menu);
    fireEvent.click(await screen.findByRole("button",{name:/Борщ/}));
    expect(screen.getByLabelText("Остаток порций")).toBeTruthy();
    expect(screen.getByLabelText("Фото для карточки",{selector:"input"})).toBeTruthy();
    expect(!!screen.queryByLabelText("Цена, ₽")).toBe(role === "ADMIN");
    expect(requests.some(path=>path.includes(role === "ADMIN"?"/admin/items":"/staff/items"))).toBe(true);
  }
  if(role === "ADMIN"){
    fireEvent.click(slots);
    expect(await screen.findByText("Шаблонов пока нет. Добавьте часы работы зала.")).toBeTruthy();
  }
});

test("pickup cards and open tickets distinguish timed dine-in, single-time takeaway and legacy orders", async () => {
  const user = {id:"staff",role:"CASHIER",full_name:"Анна",username:null};
  sessionStorage.setItem("mai-food-kitchen-session", JSON.stringify({token:"cash",expiresAt: Date.now() + 60000}));
  vi.stubGlobal("WebSocket", class { constructor() { throw Error("offline"); } });
  const base = {status:"READY",total_amount:10000,items:[],version:1,slot_start_time:null,slot_end_time:null};
  const rows = [
    {...base,id:"1",order_number:"MAI-001",fulfillment_type:"DINE_IN",start_time:"2026-12-02T09:12:00Z",end_time:"2026-12-02T09:42:00Z"},
    {...base,id:"2",order_number:"MAI-002",fulfillment_type:"TAKEAWAY",start_time:"2026-12-02T10:07:00Z",end_time:null},
    {...base,id:"3",order_number:"MAI-003",slot_start_time:"2026-12-02T11:00:00Z",slot_end_time:"2026-12-02T11:30:00Z"},
  ];
  vi.stubGlobal("fetch", async (path:string) => Response.json(path.endsWith("/users/me") ? user : {items:rows.toReversed(),total:3}));
  render(<Home/>);
  const queue = await screen.findByRole("region", { name: "Очередь заказов" });
  await screen.findByRole("button", { name: /MAI-001/ });
  expect(Array.from(queue.querySelectorAll("button strong"), item => item.textContent))
    .toEqual(["MAI-001", "MAI-002", "MAI-003"]);
  for (const [number, time] of [
    ["MAI-001",/В зале .*12:12–12:42/],
    ["MAI-002",/С собой .*13:07/],
    ["MAI-003",/14:00–14:30/],
  ] as const) {
    const card = await screen.findByRole("button",{name:new RegExp(number)});
    expect(card.textContent).toMatch(time);
    fireEvent.click(card);
    const ticket = screen.getByRole("region",{name:"Рабочая карточка"});
    expect(ticket.textContent).toMatch(time);
    expect(screen.getByRole("button",{name:"Подтвердить выдачу"})).toBeTruthy();
  }
});

test("the pending filter shows orders the cook can start", async () => {
  const user = { id: "staff", role: "COOK", full_name: "Анна", username: null };
  sessionStorage.setItem("mai-food-kitchen-session", JSON.stringify({ token: "cook", expiresAt: Date.now() + 60000 }));
  vi.stubGlobal("WebSocket", class { constructor() { throw Error("offline"); } });
  const base = { total_amount: 10000, items: [], version: 1, slot_start_time: null, slot_end_time: null };
  const rows = [
    { ...base, id: "a", order_number: "MAI-001", status: "PENDING" },
    { ...base, id: "b", order_number: "MAI-002", status: "PREPARING" },
  ];
  vi.stubGlobal("fetch", async (path: string) => Response.json(path.endsWith("/users/me") ? user : { items: rows, total: 2 }));
  render(<Home />);
  await screen.findByRole("button", { name: /MAI-002/ });
  fireEvent.click(screen.getByRole("button", { name: "Ожидают обработки" }));
  expect(screen.queryByRole("button", { name: /MAI-002/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /MAI-001/ }));
  expect(screen.getByRole("button", { name: "Начать приготовление" })).toBeTruthy();
});
