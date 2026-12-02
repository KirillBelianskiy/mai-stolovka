// Isolated static-export preview with synthetic API fixtures. Never used by the application.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../out");
const categories = ["Супы", "Горячее", "Напитки"].map((name, index) => ({
  id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
  name,
  sort_order: index,
}));
const names = [
  "Суп-пюре из тыквы",
  "Куриный суп с лапшой",
  "Борщ со сметаной",
  "Куриная котлета с пюре",
  "Гречка с овощами",
  "Паста с курицей",
  "Рис с овощами",
  "Компот из сухофруктов",
];
const items = Array.from({ length: 28 }, (_, index) => ({
  id: `10000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
  category_id: categories[index < 3 ? 0 : index > 25 ? 2 : 1].id,
  name: names[index % names.length] + (index >= 8 ? ` · ${index + 1}` : ""),
  description:
    index % 3 === 0
      ? "Нежный вкус, сезонные овощи и немного хорошего настроения."
      : "Классический обед в столовой МАИ.",
  price: [14500, 12000, 13550, 24000, 9500, 21500, 8500, 4500][index % 8],
  is_available: true,
  image_url: null,
}));
const mime = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
};
const previewUser = {
  id: "30000000-0000-4000-8000-000000000001", telegram_id: null,
  username: "preview", full_name: "Анна", role: "CLIENT", created_at: "2026-01-01T00:00:00Z",
};
const previewOrders = new Map();
const previewKeys = new Map();
const lostCheckoutKeys = new Set();
const server = createServer(async (request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  const scenario = new URL(
    request.headers.referer ?? "http://127.0.0.1",
  ).searchParams.get("scenario");
  // Optional same-origin proxies for explicitly launched disposable services only.
  const prefix = url.pathname.startsWith("/api/v1/users/")
    ? "/api/v1/users"
    : "/api/v1/orders";
  const testUrl = prefix.endsWith("users")
    ? process.env.MAI_USER_TEST_URL
    : process.env.MAI_ORDER_TEST_URL;
  if (testUrl && url.pathname.startsWith(prefix + "/")) {
    try {
      const target = new URL(testUrl);
      if (!["localhost", "127.0.0.1"].includes(target.hostname))
        throw new Error("Local only");
      const headers = {};
      for (const name of [
        "authorization",
        "cookie",
        "origin",
        "content-type",
        "idempotency-key",
      ]) {
        if (request.headers[name]) headers[name] = request.headers[name];
      }
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const result = await fetch(
        new URL(url.pathname.replace(prefix, "") + url.search, target),
        {
          method: request.method,
          headers,
          body: ["GET", "HEAD"].includes(request.method)
            ? undefined
            : Buffer.concat(chunks),
          redirect: "error",
          signal: AbortSignal.timeout(10000),
        },
      );
      const payload = Buffer.from(await result.arrayBuffer());
      const key = request.headers["idempotency-key"];
      // Simulate losing an ACK only after the real service has committed/responded.
      if (
        scenario === "lost-checkout" &&
        url.pathname === "/api/v1/orders/" &&
        request.method === "POST" &&
        result.status === 201 &&
        key &&
        !lostCheckoutKeys.has(key)
      ) {
        lostCheckoutKeys.add(key);
        request.socket.destroy();
        return;
      }
      response.writeHead(result.status, {
        "Content-Type":
          result.headers.get("content-type") ?? "application/json",
        "Cache-Control": "no-store",
        "Set-Cookie": result.headers.getSetCookie(),
      });
      response.end(payload);
    } catch {
      response.writeHead(502).end("Disposable User Service unavailable");
    }
    return;
  }
  function json(body, status = 200) {
    response.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    response.end(JSON.stringify(body));
  }
  if (url.pathname.startsWith("/api/")) {
    if (scenario === "slow")
      await new Promise((resolve) => setTimeout(resolve, 2200));
    if (scenario === "error") return json({ detail: "Synthetic outage" }, 503);
    if (scenario === "booking") {
      if (url.pathname === "/api/v1/users/auth/session") return json({
        access_token: "synthetic-preview", token_type: "bearer", expires_in: 900, user: previewUser,
      });
      if (url.pathname === "/api/v1/users/me") return json(previewUser);
      if (url.pathname === "/api/v1/orders/wallet") return json({
        user_id: previewUser.id, balance: 200000, currency: "RUB", demo: true, checkout_payment_enabled: false,
      });
      if (url.pathname === "/api/v1/orders/availability") {
        const date = url.searchParams.get("date"), mode = url.searchParams.get("fulfillment_type");
        const minute = url.searchParams.get("time");
        const midnight = Date.parse(date + "T00:00:00+03:00");
        const first = Math.max(0, Math.floor((Date.now() - midnight) / 60000) + 1);
        const requestedDuration = url.searchParams.get("duration_minutes");
        function option(index) {
          if (!Number.isInteger(index) || index < first || index >= 1440) return null;
          const maximum = Math.min(60, 1440 - index);
          const duration = mode === "TAKEAWAY" ? null : Number(requestedDuration ?? Math.min(30, maximum));
          if (duration !== null && (!Number.isInteger(duration) || duration < 1 || duration > maximum)) return null;
          const start = new Date(midnight + index * 60000);
          return {
            start_time: start.toISOString(), end_time: duration ? new Date(+start + duration * 60000).toISOString() : null,
            duration_minutes: duration, duration_options: duration ? [...new Set([duration, maximum])].sort((a, b) => a - b) : [],
          };
        }
        const [h, m] = minute?.split(":").map(Number) ?? [];
        return json({ date, fulfillment_type: mode, selection: minute ? option(h * 60 + m) : null,
          alternatives: [0, 5, 10].map(offset => option(first + offset)).filter(Boolean) });
      }
      if (url.pathname === "/api/v1/orders/" && request.method === "POST") {
        const key = request.headers["idempotency-key"];
        if (previewKeys.has(key)) return json(previewKeys.get(key), 201);
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        const now = new Date().toISOString(), id = crypto.randomUUID();
        const end = body.duration_minutes ? new Date(Date.parse(body.start_time) + body.duration_minutes * 60000).toISOString() : null;
        const order = {
          id, user_id: previewUser.id, order_number: "MAI-" + String(previewOrders.size + 142).padStart(6, "0"),
          fulfillment_type: body.fulfillment_type, start_time: body.start_time, end_time: end,
          slot_id: null, slot_start_time: body.start_time, slot_end_time: end ?? body.start_time,
          total_amount: body.expected_total_amount, status: "PENDING", payment_status: "NOT_REQUIRED",
          version: 1, created_at: now, updated_at: now,
          items: body.items.map((line) => {
            const item = items.find((item) => item.id === line.menu_item_id);
            return { ...line, id: crypto.randomUUID(), name_at_moment: item.name, price_at_moment: item.price };
          }),
        };
        previewOrders.set(id, order);
        previewKeys.set(key, order);
        return json(order, 201);
      }
      if (url.pathname === "/api/v1/orders/") {
        const offset = Number(url.searchParams.get("offset") ?? 0);
        return json({ items: [...previewOrders.values()].reverse().slice(offset, offset + 10), total: previewOrders.size, limit: 10, offset });
      }
      const order = previewOrders.get(url.pathname.split("/").at(-1));
      if (order) return json(order);
    }
    if (url.pathname === "/api/v1/menu/categories") return json(categories);
    if (url.pathname === "/api/v1/menu/items") {
      const all =
        scenario === "empty"
          ? []
          : items.filter(
              (item) =>
                !url.searchParams.has("category_id") ||
                item.category_id === url.searchParams.get("category_id"),
            );
      const offset = Number(url.searchParams.get("offset") ?? 0),
        limit = Number(url.searchParams.get("limit") ?? 24);
      return json({
        items: all.slice(offset, offset + limit),
        total: all.length,
        limit,
        offset,
      });
    }
    const found = items.find(
      (item) => `/api/v1/menu/items/${item.id}` === url.pathname,
    );
    if (found && scenario !== "unavailable") return json(found);
    return json({ detail: "Not found" }, 404);
  }
  let path;
  try {
    path = resolve(root, "." + decodeURIComponent(url.pathname));
  } catch {
    response.writeHead(400).end();
    return;
  }
  if (path !== root && !path.startsWith(root + sep)) {
    response.writeHead(403).end();
    return;
  }
  if (!extname(path)) path = join(path, "index.html");
  try {
    const data = await readFile(path);
    response.writeHead(200, {
      "Content-Type": mime[extname(path)] ?? "application/octet-stream",
      "Cache-Control": "no-store",
    });
    response.end(data);
  } catch {
    response.writeHead(404).end("Not found");
  }
});
server.listen(Number(process.env.MAI_PREVIEW_PORT ?? 8765), "127.0.0.1", () =>
  console.log("Synthetic Mini App preview: http://127.0.0.1:" + server.address().port),
);
