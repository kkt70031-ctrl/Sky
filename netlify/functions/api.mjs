import { getStore } from "@netlify/blobs";

export const config = { path: "/api/*" };

const TURFS = {
  nets: { name: "Practice Nets", wd: 600, we: 750, night: 100 },
  box:  { name: "Box Turf",      wd: 1400, we: 1800, night: 300 },
  full: { name: "Full Ground",   wd: 3800, we: 4800, night: 600 },
};
const OPEN = 8, LAST = 22;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

const istDate = (offsetDays = 0) => {
  const t = new Date(Date.now() + 5.5 * 3600e3 + offsetDays * 86400e3);
  return t.toISOString().slice(0, 10);
};
const istHour = () => new Date(Date.now() + 5.5 * 3600e3).getUTCHours();

async function verifyGoogle(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.get("authorization") || "");
  if (!m) return null;
  const cid = process.env.GOOGLE_CLIENT_ID;
  if (!cid) return null;
  try {
    const r = await fetch("https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(m[1]));
    if (!r.ok) return null;
    const t = await r.json();
    if (t.aud !== cid) return null;
    if (!(t.iss === "accounts.google.com" || t.iss === "https://accounts.google.com")) return null;
    if (Number(t.exp) * 1000 < Date.now()) return null;
    if (String(t.email_verified) !== "true") return null;
    return { uid: t.sub, email: t.email, name: t.name || t.email };
  } catch { return null; }
}

const isWeekend = (iso) => { const d = new Date(iso + "T00:00:00Z").getUTCDay(); return d === 0 || d === 6; };
const price = (turf, iso, h) => {
  const T = TURFS[turf];
  return (isWeekend(iso) ? T.we : T.wd) + (h >= 18 ? T.night : 0);
};

export default async (req) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api\/?/, "").replace(/\/$/, "");
  const bookings = getStore("bookings");
  const joins = getStore("joins");

  try {
    if (req.method === "GET" && path === "config") {
      return json({ live: true, clientId: process.env.GOOGLE_CLIENT_ID || "" });
    }

    if (req.method === "GET" && path === "slots") {
      const turf = url.searchParams.get("turf"), date = url.searchParams.get("date");
      if (!TURFS[turf] || !/^\d{4}-\d{2}-\d{2}$/.test(date || "")) return json({ error: "bad_request" }, 400);
      const { blobs } = await bookings.list({ prefix: `s/${turf}/${date}/` });
      const hours = blobs.map((b) => Number(b.key.split("/").pop())).filter((n) => !Number.isNaN(n));
      return json({ booked: hours });
    }

    if (req.method === "POST" && path === "book") {
      const user = await verifyGoogle(req);
      if (!user) return json({ error: "auth" }, 401);
      const body = await req.json().catch(() => ({}));
      const { turf, date } = body;
      const hours = [...new Set((body.hours || []).map(Number))].sort((a, b) => a - b);
      if (!TURFS[turf] || !/^\d{4}-\d{2}-\d{2}$/.test(date || "") || !hours.length || hours.length > 8)
        return json({ error: "bad_request" }, 400);
      if (hours.some((h) => !Number.isInteger(h) || h < OPEN || h > LAST)) return json({ error: "bad_hours" }, 400);
      const today = istDate(0);
      if (date < today || date > istDate(7)) return json({ error: "bad_date" }, 400);
      if (date === today && hours.some((h) => h <= istHour())) return json({ error: "past" }, 400);

      const id = "SS" + Math.floor(100000 + Math.random() * 900000);
      const total = hours.reduce((s, h) => s + price(turf, date, h), 0);
      const record = { id, turf, date, hours, total, uid: user.uid, name: user.name, email: user.email, at: new Date().toISOString() };
      const taken = [];
      for (const h of hours) {
        const key = `s/${turf}/${date}/${h}`;
        let ok = true;
        try {
          const res = await bookings.setJSON(key, record, { onlyIfNew: true });
          if (res && res.modified === false) ok = false;
        } catch { ok = false; }
        if (ok) taken.push(key); else {
          for (const k of taken) await bookings.delete(k);
          return json({ error: "taken", hour: h }, 409);
        }
      }
      await bookings.setJSON(`u/${user.uid}/${id}`, record);
      await bookings.setJSON(`b/${date}/${id}`, record);
      return json({ ok: true, id, total, turf: TURFS[turf].name, date, hours });
    }

    if (req.method === "GET" && path === "my") {
      const user = await verifyGoogle(req);
      if (!user) return json({ error: "auth" }, 401);
      const { blobs } = await bookings.list({ prefix: `u/${user.uid}/` });
      const items = [];
      for (const b of blobs) items.push(await bookings.get(b.key, { type: "json" }));
      return json({ bookings: items.filter(Boolean) });
    }

    if (req.method === "POST" && path === "join") {
      const body = await req.json().catch(() => ({}));
      const email = String(body.email || "").slice(0, 120);
      if (!/^\S+@\S+\.\S+$/.test(email)) return json({ error: "bad_email" }, 400);
      const roles = (Array.isArray(body.roles) ? body.roles : []).slice(0, 6).map((r) => String(r).slice(0, 40));
      await joins.setJSON(`j/${Date.now()}`, { email, roles, at: new Date().toISOString() });
      return json({ ok: true });
    }

    if (req.method === "GET" && path === "admin") {
      const key = process.env.ADMIN_KEY;
      if (!key || req.headers.get("x-admin-key") !== key) return json({ error: "auth" }, 401);
      const { blobs } = await bookings.list({ prefix: "b/" });
      const items = [];
      for (const b of blobs) items.push(await bookings.get(b.key, { type: "json" }));
      const jl = await joins.list({ prefix: "j/" });
      const apps = [];
      for (const b of jl.blobs) apps.push(await joins.get(b.key, { type: "json" }));
      items.sort((a, b) => (a.date + String(a.hours[0]).padStart(2, "0")).localeCompare(b.date + String(b.hours[0]).padStart(2, "0")));
      return json({ bookings: items.filter(Boolean), joins: apps.filter(Boolean) });
    }

    return json({ error: "not_found" }, 404);
  } catch (e) {
    return json({ error: "server" }, 500);
  }
};
