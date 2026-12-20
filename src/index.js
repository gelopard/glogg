import { DurableObject } from "cloudflare:workers";
import qrcode from "qrcode-generator";

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ";

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const clean = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

function randomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join("");
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class Tasting extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.schema();
  }

  schema() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, label TEXT NOT NULL, secret TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS people (pid TEXT PRIMARY KEY, name TEXT NOT NULL, joined INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS votes (
        pid TEXT NOT NULL, item INTEGER NOT NULL, score INTEGER, note TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (pid, item)
      );
      CREATE TABLE IF NOT EXISTS photos (item INTEGER PRIMARY KEY, data BLOB NOT NULL, v INTEGER NOT NULL);
    `);
  }

  // How long a tasting is kept after its last change, in milliseconds.
  keep() {
    const days = Number(this.env.RETAIN_DAYS);
    return (days > 0 ? days : 90) * 86400000;
  }

  async forget() {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.schema();
  }

  // Nobody came back to it: the tasting and everything in it goes.
  async alarm() {
    await this.forget();
  }

  meta(k) {
    const row = this.sql.exec("SELECT v FROM meta WHERE k = ?", k).toArray()[0];
    return row ? row.v : null;
  }

  setMeta(k, v) {
    this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, String(v));
  }

  async fetch(request) {
    const url = new URL(request.url);
    const action = url.pathname;
    const body = request.method === "POST" && action !== "/photo" ? await request.json().catch(() => ({})) : {};

    if (action === "/create") {
      if (this.meta("name") !== null) return json({ error: "taken" }, 409);
      const token = randomToken();
      this.setMeta("name", body.name);
      this.setMeta("token", token);
      this.setMeta("open", "1");
      this.setMeta("revealed", "0");
      body.items.forEach((it, i) => {
        this.sql.exec("INSERT INTO items (id, label, secret) VALUES (?, ?, ?)", i + 1, it.label, it.secret);
      });
      await this.ctx.storage.setAlarm(Date.now() + this.keep());
      return json({ token });
    }

    if (this.meta("name") === null) return json({ error: "Provningen finns inte." }, 404);

    const isAdmin = (request.headers.get("x-admin") || url.searchParams.get("token") || "") === this.meta("token");

    // Every change pushes the day it is forgotten forward. A tasting from before this rule gets its day now.
    if (request.method !== "GET" || (await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + this.keep());
    }

    if (action === "/admin" && body.destroy === true) {
      if (!isAdmin) return json({ error: "Fel adminlänk." }, 403);
      await this.forget();
      return json({ ok: true });
    }
    const open = this.meta("open") === "1";
    const revealed = this.meta("revealed") === "1";

    if (action === "/photo") {
      if (!isAdmin) return json({ error: "Fel adminlänk." }, 403);
      const item = Number(url.searchParams.get("item"));
      if (!this.sql.exec("SELECT 1 FROM items WHERE id = ?", item).toArray().length) return json({ error: "Okänd glögg." }, 400);
      if (request.method === "DELETE") {
        this.sql.exec("DELETE FROM photos WHERE item = ?", item);
        return json(this.state("", true));
      }
      const data = await request.arrayBuffer();
      if (!data.byteLength || data.byteLength > 1500000) return json({ error: "Bilden är för stor." }, 400);
      this.sql.exec(
        "INSERT INTO photos (item, data, v) VALUES (?, ?, ?) ON CONFLICT(item) DO UPDATE SET data = excluded.data, v = excluded.v",
        item, data, Date.now(),
      );
      return json(this.state("", true));
    }

    if (action === "/img") {
      // A bottle would give a blind tasting away: only the admin sees it before the reveal.
      if (!revealed && !isAdmin && this.meta("showItems") !== "1") return json({ error: "not found" }, 404);
      const row = this.sql.exec("SELECT data FROM photos WHERE item = ?", Number(url.searchParams.get("item"))).toArray()[0];
      if (!row) return json({ error: "not found" }, 404);
      return new Response(row.data, { headers: { "content-type": "image/jpeg", "cache-control": "private, no-store" } });
    }

    if (action === "/state") return json(this.state(url.searchParams.get("p") || "", isAdmin, url.searchParams.get("full") === "1"));

    if (action === "/join") {
      const pid = clean(body.pid, 40);
      const name = clean(body.name, 30);
      if (!pid || !name) return json({ error: "Skriv ditt namn." }, 400);
      this.sql.exec(
        "INSERT INTO people (pid, name, joined) VALUES (?, ?, ?) ON CONFLICT(pid) DO UPDATE SET name = excluded.name",
        pid, name, Date.now(),
      );
      return json(this.state(pid, isAdmin));
    }

    if (action === "/vote") {
      const pid = clean(body.pid, 40);
      const item = Number(body.item);
      if (!open && !isAdmin) return json({ error: "Röstningen är stängd." }, 403);
      if (!this.sql.exec("SELECT 1 FROM people WHERE pid = ?", pid).toArray().length) {
        return json({ error: "Skriv ditt namn först." }, 400);
      }
      if (!this.sql.exec("SELECT 1 FROM items WHERE id = ?", item).toArray().length) {
        return json({ error: "Okänd glögg." }, 400);
      }
      const score = body.score === null ? null : Number(body.score);
      if (score !== null && !(Number.isInteger(score) && score >= 1 && score <= 5)) {
        return json({ error: "Betyget ska vara 1 till 5." }, 400);
      }
      this.sql.exec(
        `INSERT INTO votes (pid, item, score, note) VALUES (?, ?, ?, ?)
         ON CONFLICT(pid, item) DO UPDATE SET score = excluded.score, note = excluded.note`,
        pid, item, score, clean(body.note, 300),
      );
      return json({ ok: true });
    }

    if (action === "/admin") {
      if (!isAdmin) return json({ error: "Fel adminlänk." }, 403);
      if (typeof body.open === "boolean") this.setMeta("open", body.open ? "1" : "0");
      if (typeof body.revealed === "boolean") this.setMeta("revealed", body.revealed ? "1" : "0");
      if (typeof body.showItems === "boolean") this.setMeta("showItems", body.showItems ? "1" : "0");
      if (Array.isArray(body.items)) {
        // The list sent is the whole list: a row with a known id is renamed, one without is
        // added, and a glogg left out is removed with its scores.
        const list = body.items.map((it) => ({ id: Number(it && it.id) || 0, label: clean(it && it.label, 40), secret: clean(it && it.secret, 60) }));
        if (!list.length || list.length > 12) return json({ error: "Det ska vara 1 till 12 glögg." }, 400);
        if (list.some((it) => !it.label)) return json({ error: "Varje glögg behöver ett namn." }, 400);
        const known = this.sql.exec("SELECT id FROM items").toArray().map((r) => r.id);
        let next = Math.max(0, ...known, Number(this.meta("lastItem") || 0));
        const keep = [];
        for (const it of list) {
          if (known.includes(it.id) && !keep.includes(it.id)) {
            this.sql.exec("UPDATE items SET label = ?, secret = ? WHERE id = ?", it.label, it.secret, it.id);
            keep.push(it.id);
          } else {
            next += 1;
            this.sql.exec("INSERT INTO items (id, label, secret) VALUES (?, ?, ?)", next, it.label, it.secret);
            keep.push(next);
          }
        }
        this.setMeta("lastItem", next);
        for (const id of known) {
          if (!keep.includes(id)) {
            this.sql.exec("DELETE FROM votes WHERE item = ?", id);
            this.sql.exec("DELETE FROM photos WHERE item = ?", id);
            this.sql.exec("DELETE FROM items WHERE id = ?", id);
          }
        }
      }
      if (typeof body.remove === "string") {
        this.sql.exec("DELETE FROM votes WHERE pid = ?", body.remove);
        this.sql.exec("DELETE FROM people WHERE pid = ?", body.remove);
      }
      return json(this.state("", true));
    }

    if (action === "/csv") {
      if (!isAdmin) return json({ error: "Fel adminlänk." }, 403);
      return new Response(this.csv(), {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="gloggprovning.csv"`,
        },
      });
    }

    return json({ error: "not found" }, 404);
  }

  state(pid, isAdmin, early = false) {
    const open = this.meta("open") === "1";
    const revealed = this.meta("revealed") === "1";
    // Scores and who gave them stay hidden from everyone, the admin too, until the reveal.
    // The admin's presentation asks for them early, on purpose.
    const full = revealed || (isAdmin && early);
    // The admin's choice: real names and bottles on show while the voting goes on.
    const showItems = this.meta("showItems") === "1";
    const items = this.sql.exec("SELECT id, label, secret FROM items ORDER BY id").toArray();
    const people = this.sql.exec("SELECT pid, name FROM people ORDER BY joined").toArray();
    const votes = this.sql.exec("SELECT pid, item, score, note FROM votes").toArray();
    const nameOf = new Map(people.map((p) => [p.pid, p.name]));
    const photoOf = new Map(this.sql.exec("SELECT item, v FROM photos").toArray().map((r) => [r.item, r.v]));

    const out = {
      name: this.meta("name"),
      build: this.env.BUILD || "",
      showItems,
      open,
      revealed,
      admin: isAdmin,
      people: people.length,
      items: items.map((it) => {
        const scored = votes.filter((v) => v.item === it.id && v.score !== null);
        const row = { id: it.id, label: it.label, votes: scored.length };
        if (isAdmin || showItems) row.secret = it.secret;
        if ((isAdmin || full || showItems) && photoOf.has(it.id)) row.photo = photoOf.get(it.id);
        if (full) {
          row.secret = it.secret;
          row.avg = scored.length ? scored.reduce((s, v) => s + v.score, 0) / scored.length : null;
          row.scores = scored.map((v) => v.score);
          row.notes = votes
            .filter((v) => v.item === it.id && v.note && nameOf.has(v.pid))
            .map((v) => ({ name: nameOf.get(v.pid), note: v.note }));
        }
        return row;
      }),
    };

    if (pid && nameOf.has(pid)) {
      out.me = { name: nameOf.get(pid), votes: {} };
      for (const v of votes) if (v.pid === pid) out.me.votes[v.item] = { score: v.score, note: v.note };
    }

    // For handing a participant their link back. The admin page shows it only on request.
    if (isAdmin) out.links = people.map((p) => ({ pid: p.pid, name: p.name }));

    if (full) {
      out.table = people.map((p) => ({
        pid: p.pid,
        name: p.name,
        scores: items.map((it) => {
          const v = votes.find((x) => x.pid === p.pid && x.item === it.id);
          return v ? v.score : null;
        }),
      }));
    }
    return out;
  }

  csv() {
    const items = this.sql.exec("SELECT id, label, secret FROM items ORDER BY id").toArray();
    const people = this.sql.exec("SELECT pid, name FROM people ORDER BY joined").toArray();
    const votes = this.sql.exec("SELECT pid, item, score, note FROM votes").toArray();
    const cell = (v) => {
      let s = v === null || v === undefined ? "" : String(v);
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return `"${s.replace(/"/g, '""')}"`;
    };
    const lines = [["Deltagare", "Glögg", "Namn", "Betyg", "Anteckning"].map(cell).join(";")];
    for (const p of people) {
      for (const it of items) {
        const v = votes.find((x) => x.pid === p.pid && x.item === it.id);
        lines.push([p.name, it.label, it.secret, v ? v.score : "", v ? v.note : ""].map(cell).join(";"));
      }
    }
    return "\ufeff" + lines.join("\r\n") + "\r\n";
  }
}

function qrSvg(text) {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const m = 2;
  let path = "";
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.isDark(r, c)) path += `M${c + m} ${r + m}h1v1h-1z`;
    }
  }
  const size = n + m * 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/api/new" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const name = clean(body.name, 60) || "Glöggprovning";
      const items = (Array.isArray(body.items) ? body.items : [])
        .slice(0, 12)
        .map((it) => ({ label: clean(it && it.label, 40), secret: clean(it && it.secret, 60) }))
        .filter((it) => it.label);
      if (items.length < 1) return json({ error: "Lägg till minst en glögg." }, 400);
      for (let i = 0; i < 6; i++) {
        const code = randomCode();
        const stub = env.TASTING.get(env.TASTING.idFromName(code));
        const res = await stub.fetch("https://do/create", { method: "POST", body: JSON.stringify({ name, items }) });
        if (res.ok) return json({ code, token: (await res.json()).token });
      }
      return json({ error: "Försök igen." }, 500);
    }

    let m = path.match(/^\/api\/t\/([A-Za-z]{4})\/(state|join|vote|admin|csv|photo|img)$/);
    if (m) {
      const code = m[1].toUpperCase();
      const stub = env.TASTING.get(env.TASTING.idFromName(code));
      return stub.fetch(new Request(`https://do/${m[2]}${url.search}`, request));
    }

    m = path.match(/^\/qr\/([A-Za-z]{4})\.svg$/);
    if (m) {
      const who = url.searchParams.get("p");
      const target = `${url.origin}/${m[1].toUpperCase()}` + (who && /^[A-Za-z0-9-]{6,40}$/.test(who) ? `?p=${who}` : "");
      return new Response(qrSvg(target), {
        headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" },
      });
    }

    if (path === "/api/info") {
      const days = Number(env.RETAIN_DAYS);
      return json({ operator: env.OPERATOR || "", contact: env.CONTACT || "", source: env.SOURCE || "", days: days > 0 ? days : 90 });
    }

    if (path.startsWith("/api/")) return json({ error: "not found" }, 404);

    // Every page is the same document; the client reads the path.
    return env.ASSETS.fetch(new Request(new URL("/", url), { headers: request.headers }));
  },
};
