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
      input.includes("/slots") ? [] :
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
    expect(await screen.findByText("На этот день интервалов пока нет.")).toBeTruthy();
  }
});
