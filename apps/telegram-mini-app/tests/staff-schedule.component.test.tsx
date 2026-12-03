import { afterEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { SchedulePanel } from "../../kitchen-app/src/components/schedule-panel";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

test("admin saves a recurring lunch limit, disables service and edits the disabled template", async () => {
  const writes: Array<{url:string; method:string; body: Record<string,unknown>}> = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (!init.method) return Response.json([]);
    const body = JSON.parse(String(init.body));
    writes.push({url, method:init.method, body});
    return Response.json({...body, id:"lunch"});
  });
  render(<SchedulePanel session={{token:"admin", expiresAt: Infinity,
    user:{id:"staff",full_name:"Анна",username:null,role:"ADMIN"}}} onUnauthorized={() => {}}/>);
  await screen.findByText(/Шаблонов пока нет/);
  fireEvent.click(screen.getByRole("button",{name:"Добавить шаблон"}));
  fireEvent.change(screen.getByLabelText("Название"),{target:{value:"Обед"}});
  fireEvent.click(screen.getByRole("button",{name:"Пт"}));
  fireEvent.click(screen.getByRole("button",{name:"Добавить особые часы"}));
  fireEvent.change(screen.getByLabelText("С (МСК)"),{target:{value:"12:00"}});
  fireEvent.change(screen.getByLabelText("До (МСК)"),{target:{value:"13:00"}});
  fireEvent.click(screen.getByRole("button",{name:"Сохранить"}));
  await screen.findByText("Расписание сохранено.");
  expect(writes[0]).toMatchObject({url:"/api/v1/orders/schedule/templates",method:"POST",body:{
    weekdays:[1,2,3,4], enabled:true, exceptions:[{opens_at:"12:00",closes_at:"13:00",max_duration_minutes:30}],
  }});
  const preview = within(screen.getByRole("region",{name:"Предпросмотр недели"}));
  expect(preview.getAllByText("10:00–16:00 · Обед")).toHaveLength(4);
  const toggle = screen.getByRole("switch",{name:"Статус шаблона «Обед»"});
  fireEvent.click(toggle);
  await screen.findByText("Выключен");
  expect(writes[1]).toMatchObject({url:"/api/v1/orders/schedule/templates/lunch",method:"PUT",body:{enabled:false}});
  expect(preview.getAllByText("Закрыто")).toHaveLength(7);
  fireEvent.click(screen.getByRole("button",{name:/Обед.*10:00/}));
  expect(screen.getByLabelText<HTMLInputElement>("Название").value).toBe("Обед");
  expect(screen.getByRole<HTMLInputElement>("switch",{name:"Выключен для новых заказов"}).checked).toBe(false);
});
