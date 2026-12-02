import { afterEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { OccupancyCard } from "../../kitchen-app/src/components/occupancy-card";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("the occupancy slider runs from now until closing and switches hall artwork", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
    date: "2026-12-02",
    current_minute: 720,
    closing_minute: 840,
    points: [
      { minute: 720, capacity: 20, reserved: 0 },
      { minute: 730, capacity: 20, reserved: 14 },
      { minute: 750, capacity: 20, reserved: 20 },
      { minute: 840, capacity: null, reserved: 0 },
    ],
  }))));
  const { container } = render(<OccupancyCard session={{
    token: "fake",
    expiresAt: Date.now() + 30_000,
    user: { id: "admin", username: "admin", full_name: "Оператор", role: "ADMIN" },
  }} onUnauthorized={() => {}} />);
  const slider = await screen.findByRole("slider");
  expect(slider.getAttribute("min")).toBe("720");
  expect(slider.getAttribute("max")).toBe("840");
  expect(slider.getAttribute("aria-valuetext")).toBe("12:00 МСК, забронировано мест: 0");
  expect(container.querySelector("img")?.src).toContain("/intervals/empty.webp");
  fireEvent.change(slider, { target: { value: "731" } });
  expect(screen.getByText("Забронировано 14 из 20 мест")).toBeTruthy();
  expect(slider.getAttribute("aria-valuetext")).toBe("12:11 МСК, забронировано мест: 14");
  expect(container.querySelector("img")?.src).toContain("/intervals/partial.webp");
  fireEvent.change(slider, { target: { value: "750" } });
  expect(container.querySelector("img")?.src).toContain("/intervals/full.webp");
  fireEvent.change(slider, { target: { value: "840" } });
  expect(screen.getByText("Вне расписания")).toBeTruthy();
});
