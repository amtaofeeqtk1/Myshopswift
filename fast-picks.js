// MyShopSwift — Today's Fast Picks
//
// A small ordered list of existing catalogue products, curated by the admin and
// shown on the website and in the mobile app. This file owns only the *selection*
// (which product, in what order, active or not, optional start/end). Names,
// prices, images and availability are always read live from the existing
// `products` table, so a price change in the catalogue editor shows up here
// immediately and there is no second copy of any product to go stale.
//
// Scheduling is evaluated at read time against the current clock — there is no
// cron job and nothing is ever deleted when a schedule ends. A pick is "live"
// when: it is active AND start <= now (or no start) AND now < end (or no end).
// Admin-entered dates are wall-clock times in FAST_PICKS_TIMEZONE (default
// Europe/London), converted to UTC on the server, so DST is handled in one place
// and the website, the app and the admin all agree.

const SCHEMA_LOCK_KEY = 727_002;
const MAX_PRODUCTS_PER_REQUEST = 100;
const DEFAULT_TIMEZONE = "Europe/London";

// ---------- pure helpers (exported for tests) ----------

function validTimezone(tz) {
  try { new Intl.DateTimeFormat("en-GB", { timeZone: tz }); return true; } catch (_) { return false; }
}

// Milliseconds the zone is ahead of UTC at the given instant.
function zoneOffsetMs(tz, utcMs) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit"
  }).formatToParts(new Date(utcMs));
  const g = type => Number(parts.find(p => p.type === type).value);
  return Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second")) - Math.floor(utcMs / 1000) * 1000;
}

// "2026-07-01T09:30" (wall clock in `tz`) -> Date. Also accepts full ISO strings
// that carry their own offset/Z. Returns null for anything unparseable/invalid.
function zonedLocalToUtc(input, tz) {
  if (typeof input !== "string") return null;
  const s = input.trim();
  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(s) && /^\d{4}-\d{2}-\d{2}T/.test(s)) {
    const d = new Date(s); return isNaN(d) ? null : d;
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/.exec(s);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const naive = Date.UTC(y, mo - 1, d, h, mi);
  const check = new Date(naive);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d || h > 23 || mi > 59) return null;
  let t = naive - zoneOffsetMs(tz, naive);
  const off2 = zoneOffsetMs(tz, t);
  if (naive - off2 !== t) t = naive - off2; // crossed a DST boundary: settle on the second pass
  return new Date(t);
}

// Date -> "YYYY-MM-DDTHH:mm" wall clock in `tz` (what the admin form shows).
function utcToZonedLocal(date, tz) {
  if (!date) return null;
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(date));
  const g = type => parts.find(p => p.type === type).value;
  return `${g("year")}-${g("month")}-${g("day")}T${g("hour")}:${g("minute")}`;
}

// [start, end) of a calendar day in `tz`, as UTC Dates.
function dayBoundsUtc(dateStr, tz) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ""));
  if (!m) return null;
  const start = zonedLocalToUtc(`${dateStr}T00:00`, tz);
  if (!start) return null;
  const next = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1));
  const nextStr = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, "0")}-${String(next.getUTCDate()).padStart(2, "0")}`;
  return { start, end: zonedLocalToUtc(`${nextStr}T00:00`, tz) };
}

// live | scheduled | expired | inactive
function computeState(row, now) {
  if (!row.is_active) return "inactive";
  const start = row.start_at ? new Date(row.start_at) : null, end = row.end_at ? new Date(row.end_at) : null;
  if (start && start > now) return "scheduled";
  if (end && end <= now) return "expired";
  return "live";
}

const iso = v => (v instanceof Date ? v.toISOString() : v || null);
const toDate = v => (v ? new Date(v) : null);
const intId = v => (Number.isSafeInteger(Number(v)) && Number(v) >= 1 && /^\d+$/.test(String(v)) ? Number(v) : null);

module.exports = function createFastPicks({ db, timezone = process.env.FAST_PICKS_TIMEZONE || DEFAULT_TIMEZONE, now = () => new Date(), broadcast = () => {}, logger = console }) {
  let tz = timezone;
  if (!validTimezone(tz)) { logger.warn(`[fast-picks] Unknown FAST_PICKS_TIMEZONE "${tz}" — using ${DEFAULT_TIMEZONE}`); tz = DEFAULT_TIMEZONE; }
  let schemaReady = false;

  async function withTransaction(fn) {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch (_) { /* connection gone */ }
      throw error;
    } finally { client.release(); }
  }

  // products.id is INTEGER. ON DELETE CASCADE means deleting a product from the
  // catalogue removes its pick (no orphan can ever reach a customer). Normal
  // catalogue saves upsert products and never delete-and-reinsert, so they do not
  // touch picks.
  async function ensureSchema() {
    try {
      await db.query(`CREATE TABLE IF NOT EXISTS fast_picks (
        id serial PRIMARY KEY,
        product_id integer NOT NULL UNIQUE REFERENCES products(id) ON DELETE CASCADE,
        display_order integer NOT NULL DEFAULT 0,
        is_active boolean NOT NULL DEFAULT true,
        start_at timestamptz,
        end_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fast_picks_window_chk CHECK (start_at IS NULL OR end_at IS NULL OR end_at > start_at)
      )`);
      await db.query(`CREATE INDEX IF NOT EXISTS fast_picks_order_idx ON fast_picks (display_order, id)`);
      schemaReady = true;
      return { ok: true };
    } catch (error) {
      logger.error("[fast-picks] Schema setup failed — Fast Picks endpoints will return 503 until fixed:", error.message);
      return { ok: false, error: error.message };
    }
  }

  const SELECT_JOINED = `SELECT f.id, f.product_id, f.display_order, f.is_active, f.start_at, f.end_at, f.created_at, f.updated_at,
      p.name, p.category, p.price, p.old_price, p.image, p.available
    FROM fast_picks f JOIN products p ON p.id = f.product_id ORDER BY f.display_order, f.id`;

  const productOf = r => ({
    name: r.name, category: r.category || "", price: Number(r.price),
    old: r.old_price === null || r.old_price === undefined ? undefined : Number(r.old_price),
    image: r.image || "", available: r.available !== false
  });

  // ---------- public read: what customers see right now ----------
  async function listLive() {
    const at = now();
    const { rows } = await db.query(SELECT_JOINED);
    const live = rows.filter(r => computeState(r, at) === "live");
    // When should clients look again? The nearest future start or end among active picks.
    let next = null;
    for (const r of rows) {
      if (!r.is_active) continue;
      for (const t of [toDate(r.start_at), toDate(r.end_at)]) if (t && t > at && (!next || t < next)) next = t;
    }
    return {
      picks: live.map((r, i) => ({ productId: r.product_id, order: i + 1, ...productOf(r) })),
      serverTime: at.toISOString(),
      nextChangeAt: next ? next.toISOString() : null
    };
  }

  // ---------- admin read ----------
  function adminRow(r, at) {
    const start = toDate(r.start_at), end = toDate(r.end_at);
    return {
      id: r.id, productId: r.product_id, order: r.display_order, isActive: !!r.is_active,
      startAt: iso(start), endAt: iso(end), startLocal: utcToZonedLocal(start, tz), endLocal: utcToZonedLocal(end, tz),
      state: computeState(r, at), createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
      product: productOf(r)
    };
  }
  async function listAdmin({ date } = {}) {
    const at = now();
    const { rows } = await db.query(SELECT_JOINED);
    let picks = rows.map(r => adminRow(r, at));
    let forDate = null;
    if (date) {
      const b = dayBoundsUtc(date, tz);
      if (!b) return { error: "Date must look like 2026-07-01" };
      // On that calendar day (in the configured timezone) the pick is shown at some moment.
      picks = picks.filter(p => p.isActive && (!p.startAt || new Date(p.startAt) < b.end) && (!p.endAt || new Date(p.endAt) > b.start));
      forDate = date;
    }
    const all = rows.map(r => computeState(r, at));
    return {
      picks, forDate, timezone: tz, serverTime: at.toISOString(),
      counts: { total: rows.length, live: all.filter(s => s === "live").length, scheduled: all.filter(s => s === "scheduled").length, expired: all.filter(s => s === "expired").length, inactive: all.filter(s => s === "inactive").length }
    };
  }

  // ---------- admin writes ----------
  function parseWindow(body, current = {}) {
    // undefined = leave as is, null/"" = clear, string = set
    const out = {};
    for (const [key, field] of [["startAt", "start_at"], ["endAt", "end_at"]]) {
      if (!(key in body)) continue;
      const v = body[key];
      if (v === null || v === "") { out[field] = null; continue; }
      const d = zonedLocalToUtc(v, tz);
      if (!d) return { error: `${key === "startAt" ? "Start" : "End"} date isn't valid — use the date picker` };
      out[field] = d;
    }
    const start = "start_at" in out ? out.start_at : toDate(current.start_at);
    const end = "end_at" in out ? out.end_at : toDate(current.end_at);
    if (start && end && end <= start) return { error: "The end date must be after the start date" };
    return { fields: out };
  }

  async function addProducts(body) {
    if (!body || !Array.isArray(body.productIds) || !body.productIds.length) return { error: "Choose at least one product" };
    if (body.productIds.length > MAX_PRODUCTS_PER_REQUEST) return { error: `Add at most ${MAX_PRODUCTS_PER_REQUEST} products at a time` };
    const ids = [];
    for (const raw of body.productIds) { const id = intId(raw); if (id === null) return { error: "One of the selected products is invalid" }; if (!ids.includes(id)) ids.push(id); }
    if ("isActive" in body && typeof body.isActive !== "boolean") return { error: "Active must be true or false" };
    const win = parseWindow(body);
    if (win.error) return { error: win.error };
    const isActive = body.isActive !== false;

    return withTransaction(async client => {
      await client.query(`SELECT pg_advisory_xact_lock($1)`, [SCHEMA_LOCK_KEY]);
      const found = await client.query(`SELECT id FROM products WHERE id = ANY($1::int[])`, [ids]);
      const exists = new Set(found.rows.map(r => r.id));
      const max = await client.query(`SELECT COALESCE(MAX(display_order), 0) AS m FROM fast_picks`);
      let order = Number(max.rows[0].m);
      const added = [], skipped = [];
      for (const id of ids) {
        if (!exists.has(id)) { skipped.push({ productId: id, reason: "not_found" }); continue; }
        const r = await client.query(
          `INSERT INTO fast_picks (product_id, display_order, is_active, start_at, end_at, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5, now(), now()) ON CONFLICT (product_id) DO NOTHING RETURNING id`,
          [id, order + 1, isActive, win.fields.start_at || null, win.fields.end_at || null]
        );
        if (r.rows.length) { order++; added.push(id); } else skipped.push({ productId: id, reason: "already_added" });
      }
      return { added, skipped };
    });
  }

  async function updatePick(productId, body) {
    if (!body || typeof body !== "object") return { error: "Nothing to update" };
    if ("isActive" in body && typeof body.isActive !== "boolean") return { error: "Active must be true or false" };
    if (!("isActive" in body) && !("startAt" in body) && !("endAt" in body)) return { error: "Nothing to update" };
    return withTransaction(async client => {
      const cur = await client.query(`SELECT * FROM fast_picks WHERE product_id = $1 FOR UPDATE`, [productId]);
      if (!cur.rows.length) return { error: "That product isn't in Today's Fast Picks", notFound: true };
      const win = parseWindow(body, cur.rows[0]);
      if (win.error) return { error: win.error };
      const set = { ...win.fields };
      if ("isActive" in body) set.is_active = body.isActive;
      const cols = Object.keys(set);
      await client.query(
        `UPDATE fast_picks SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(", ")}, updated_at = now() WHERE product_id = $1`,
        [productId, ...cols.map(c => set[c])]
      );
      return { ok: true };
    });
  }

  async function removePick(productId) {
    const r = await db.query(`DELETE FROM fast_picks WHERE product_id = $1 RETURNING id`, [productId]);
    return r.rows.length ? { ok: true } : { error: "That product isn't in Today's Fast Picks", notFound: true };
  }

  async function reorder(body) {
    if (!body || !Array.isArray(body.productIds)) return { error: "Send the full list of product ids in the new order" };
    const ids = body.productIds.map(intId);
    if (ids.some(i => i === null) || new Set(ids).size !== ids.length) return { error: "The order list contains an invalid or repeated product" };
    return withTransaction(async client => {
      await client.query(`SELECT pg_advisory_xact_lock($1)`, [SCHEMA_LOCK_KEY]);
      const cur = await client.query(`SELECT product_id FROM fast_picks`);
      const have = new Set(cur.rows.map(r => r.product_id));
      if (ids.length !== have.size || ids.some(i => !have.has(i))) return { error: "The list changed while you were editing. Reload and try again.", conflict: true };
      await client.query(
        `UPDATE fast_picks SET display_order = t.ord, updated_at = now()
           FROM unnest($1::int[]) WITH ORDINALITY AS t(pid, ord) WHERE fast_picks.product_id = t.pid`, [ids]);
      return { ok: true };
    });
  }

  // ---------- HTTP ----------
  function mount(app, { requireAdmin }) {
    const noStore = (req, res, next) => { res.set("Cache-Control", "no-store"); next(); };
    const needSchema = (req, res, next) => (schemaReady ? next() : res.status(503).json({ error: "Today's Fast Picks isn't available right now" }));
    const fail = (res, scope, error, message) => { logger.error(`[fast-picks] ${scope}:`, error.message); res.status(500).json({ error: message }); };
    const changed = type => { try { broadcast("fast-picks-updated", { type, at: now().toISOString() }); } catch (_) { /* never fail a save over a push */ } };
    const idParam = (req, res) => { const id = intId(req.params.productId); if (id === null) { res.status(400).json({ error: "Invalid product" }); } return id; };

    // Public: only picks that are live right now. No admin fields, no future schedule.
    app.get("/api/fast-picks", noStore, needSchema, async (req, res) => {
      try { res.json(await listLive()); } catch (error) { fail(res, "public list", error, "Could not load Today's Fast Picks"); }
    });

    app.get("/api/admin/fast-picks", noStore, requireAdmin, needSchema, async (req, res) => {
      try {
        const out = await listAdmin({ date: req.query.date });
        if (out.error) return res.status(400).json(out);
        res.json(out);
      } catch (error) { fail(res, "admin list", error, "Could not load Today's Fast Picks"); }
    });

    app.post("/api/admin/fast-picks", requireAdmin, needSchema, async (req, res) => {
      try {
        const out = await addProducts(req.body);
        if (out.error) return res.status(400).json({ error: out.error });
        if (out.added.length) changed("added");
        res.status(out.added.length ? 201 : 200).json(out);
      } catch (error) { fail(res, "add", error, "Could not add to Today's Fast Picks"); }
    });

    // Static path registered before the :productId routes.
    app.put("/api/admin/fast-picks/order", requireAdmin, needSchema, async (req, res) => {
      try {
        const out = await reorder(req.body);
        if (out.error) return res.status(out.conflict ? 409 : 400).json({ error: out.error });
        changed("reordered"); res.json({ ok: true });
      } catch (error) { fail(res, "reorder", error, "Could not save the new order"); }
    });

    app.patch("/api/admin/fast-picks/:productId", requireAdmin, needSchema, async (req, res) => {
      const id = idParam(req, res); if (id === null) return;
      try {
        const out = await updatePick(id, req.body);
        if (out.error) return res.status(out.notFound ? 404 : 400).json({ error: out.error });
        changed("updated"); res.json({ ok: true });
      } catch (error) { fail(res, "update", error, "Could not update this pick"); }
    });

    app.delete("/api/admin/fast-picks/:productId", requireAdmin, needSchema, async (req, res) => {
      const id = idParam(req, res); if (id === null) return;
      try {
        const out = await removePick(id);
        if (out.error) return res.status(404).json({ error: out.error });
        changed("removed"); res.json({ ok: true });
      } catch (error) { fail(res, "remove", error, "Could not remove this pick"); }
    });
  }

  return { ensureSchema, mount, listLive, listAdmin, addProducts, updatePick, removePick, reorder, timezone: () => tz, _markReady: () => { schemaReady = true; } };
};

Object.assign(module.exports, { zonedLocalToUtc, utcToZonedLocal, dayBoundsUtc, computeState, validTimezone });
