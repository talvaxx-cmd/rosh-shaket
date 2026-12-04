import { SQL } from "bun";
import { createHmac, timingSafeEqual, randomBytes } from "node:crypto";

const HTML = await Bun.file(new URL("./index.html", import.meta.url)).text();
const CODE = Bun.env.APP_CODE ?? "";
const SECRET = Bun.env.SESSION_SECRET || randomBytes(32).toString("hex");
const db = new SQL(Bun.env.DATABASE_URL!);

await db`create table if not exists crm_state (id int primary key, version int not null, data jsonb not null, updated_at timestamptz not null default now())`;
await db`create table if not exists crm_history (id bigserial primary key, version int not null, data jsonb not null, saved_at timestamptz not null default now())`;
await db`insert into crm_state (id, version, data) values (1, 0, ${"null"}::jsonb) on conflict (id) do nothing`;

const parse = (d: unknown) => (typeof d === "string" ? JSON.parse(d) : d);
const sign = (exp: number) => createHmac("sha256", SECRET).update("owner." + exp).digest("hex");
function authed(req: Request) {
  const m = (req.headers.get("cookie") ?? "").match(/(?:^|;\s*)crm_s=(\d+)\.([0-9a-f]{64})/);
  if (!m) return false;
  const exp = +m[1];
  if (exp < Date.now()) return false;
  const a = Buffer.from(sign(exp)), b = Buffer.from(m[2]);
  return a.length === b.length && timingSafeEqual(a, b);
}
const tries = new Map<string, { n: number; t: number }>();
const SEC = { "x-content-type-options": "nosniff", "referrer-policy": "same-origin", "x-frame-options": "DENY" };
const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...SEC, ...extra } });

Bun.serve({
  port: Number(Bun.env.PORT ?? 3000),
  maxRequestBodySize: 20 * 1024 * 1024,
  async fetch(req) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (p === "/health") return new Response("ok");
    if (p === "/api/login" && req.method === "POST") {
      const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "?";
      const t = tries.get(ip) ?? { n: 0, t: Date.now() };
      if (Date.now() - t.t > 10 * 60_000) { t.n = 0; t.t = Date.now(); }
      if (t.n >= 8) return json({ error: "too many" }, 429);
      const { code } = (await req.json().catch(() => ({}))) as { code?: string };
      const ok = !!CODE && typeof code === "string" && code.length === CODE.length && timingSafeEqual(Buffer.from(code), Buffer.from(CODE));
      if (!ok) { t.n++; tries.set(ip, t); return json({ error: "bad code" }, 401); }
      tries.delete(ip);
      const exp = Date.now() + 90 * 864e5;
      return json({ ok: true }, 200, { "set-cookie": `crm_s=${exp}.${sign(exp)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${90 * 86400}` });
    }
    if (p === "/api/logout") return json({ ok: true }, 200, { "set-cookie": "crm_s=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0" });
    if (p === "/api/state") {
      if (!authed(req)) return json({ error: "unauthorized" }, 401);
      if (req.method === "GET") {
        const [r] = await db`select version, data from crm_state where id = 1`;
        return json({ version: r.version, data: parse(r.data) });
      }
      if (req.method === "PUT") {
        const body = (await req.json().catch(() => null)) as { version?: number; data?: any } | null;
        if (!body || typeof body.version !== "number" || !body.data || !Array.isArray(body.data.biz)) return json({ error: "bad body" }, 400);
        const text = JSON.stringify(body.data);
        const rows = await db`update crm_state set version = version + 1, data = ${text}::jsonb, updated_at = now() where id = 1 and version = ${body.version} returning version`;
        if (!rows.length) {
          const [r] = await db`select version, data from crm_state where id = 1`;
          return json({ version: r.version, data: parse(r.data) }, 409);
        }
        const v = rows[0].version;
        await db`insert into crm_history (version, data) values (${v}, ${text}::jsonb)`;
        if (v % 20 === 0) await db`delete from crm_history where id not in (select id from crm_history order by id desc limit 300)`;
        return json({ version: v });
      }
      return json({ error: "method" }, 405);
    }
    if (p.startsWith("/api/")) return json({ error: "not found" }, 404);
    return new Response(HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", ...SEC } });
  },
});
console.log("listening");
