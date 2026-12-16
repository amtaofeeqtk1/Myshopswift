"use strict";
// Today's Fast Picks tests (fake SQL layer — see tests/helpers/fake-fastpicks-db.js).
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const createFastPicks = require("../fast-picks");
const { zonedLocalToUtc, utcToZonedLocal, dayBoundsUtc, computeState } = createFastPicks;
const { createFakeDb } = require("./helpers/fake-fastpicks-db");

const quiet = { error() {}, warn() {}, log() {} };
const PRODUCTS = [
  { id: 1, name: "Ground Crayfish, 200g", category: "condiments", price: "4.50" },
  { id: 2, name: "Titus Fish, pack of 3", category: "meat-seafood", price: "8.99" },
  { id: 3, name: "10,000mAh Power Bank", category: "gadgets", price: "17.99", old_price: "21.99" },
  { id: 4, name: "Local Rice, 5kg", category: "grains", price: "12.50" },
  { id: 5, name: "Bluetooth Earbuds", category: "gadgets", price: "14.99", available: false }
];
const read = f => fs.readFileSync(path.join(__dirname, "..", f), "utf8");

function setup(opts = {}) {
  const db = createFakeDb({ products: PRODUCTS });
  const clock = { t: new Date(opts.now || "2026-07-01T12:00:00Z") };
  const events = [];
  const fp = createFastPicks({ db, timezone: opts.tz, now: () => clock.t, broadcast: (n, p) => events.push([n, p]), logger: quiet });
  fp._markReady();
  return { db, fp, clock, events };
}
async function startApi({ fp }) {
  const app = express(); app.use(express.json());
  app.use((req, res, next) => { req.isAdmin = req.headers["x-admin"] === "1"; next(); });
  fp.mount(app, { requireAdmin: (req, res, next) => (req.isAdmin ? next() : res.status(401).json({ error: "Admin login required" })) });
  const server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, { admin, body } = {}) => {
    const res = await fetch(base + url, { method, headers: { "Content-Type": "application/json", ...(admin ? { "x-admin": "1" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, cache: res.headers.get("cache-control"), json: await res.json() };
  };
  return { call, close: () => new Promise(r => server.close(r)) };
}

// ------------------------------------------------------------ timezone / schedule maths
test("timezone: wall-clock times in Europe/London convert correctly across BST and GMT", () => {
  assert.equal(zonedLocalToUtc("2026-07-01T09:30", "Europe/London").toISOString(), "2026-07-01T08:30:00.000Z"); // BST = UTC+1
  assert.equal(zonedLocalToUtc("2026-12-01T09:30", "Europe/London").toISOString(), "2026-12-01T09:30:00.000Z"); // GMT
  assert.equal(zonedLocalToUtc("2026-03-29T12:00", "Europe/London").toISOString(), "2026-03-29T11:00:00.000Z"); // day clocks go forward
  assert.equal(zonedLocalToUtc("2026-07-01T09:30", "America/New_York").toISOString(), "2026-07-01T13:30:00.000Z");
  assert.equal(utcToZonedLocal(new Date("2026-07-01T08:30:00Z"), "Europe/London"), "2026-07-01T09:30", "round trip for the admin form");
  assert.equal(zonedLocalToUtc("2026-07-01T09:30:00+02:00", "Europe/London").toISOString(), "2026-07-01T07:30:00.000Z", "explicit offsets win");
  for (const bad of ["", "tomorrow", "2026-13-01T00:00", "2026-02-30T10:00", "2026-07-01T25:00", "2026-07-01", null, 5, undefined]) assert.equal(zonedLocalToUtc(bad, "Europe/London"), null, String(bad));
});
test("timezone: a calendar day is 23h/24h/25h long around DST changes", () => {
  const len = d => { const b = dayBoundsUtc(d, "Europe/London"); return (b.end - b.start) / 36e5; };
  assert.equal(len("2026-07-01"), 24); assert.equal(len("2026-03-29"), 23); assert.equal(len("2026-10-25"), 25);
  assert.equal(dayBoundsUtc("nope", "Europe/London"), null);
});
test("computeState: live / scheduled / expired / inactive", () => {
  const now = new Date("2026-07-01T12:00:00Z"), d = s => new Date(s);
  assert.equal(computeState({ is_active: true }, now), "live");
  assert.equal(computeState({ is_active: false }, now), "inactive");
  assert.equal(computeState({ is_active: true, start_at: d("2026-07-02T00:00:00Z") }, now), "scheduled");
  assert.equal(computeState({ is_active: true, end_at: d("2026-07-01T12:00:00Z") }, now), "expired", "end is exclusive");
  assert.equal(computeState({ is_active: true, start_at: d("2026-07-01T12:00:00Z"), end_at: d("2026-07-01T12:00:01Z") }, now), "live", "start is inclusive");
  assert.equal(computeState({ is_active: false, start_at: d("2020-01-01T00:00:00Z") }, now), "inactive", "manual deactivation always wins");
});

// ------------------------------------------------------------ add / duplicates / validation
test("add: several products at once keep the chosen order; prices/names come from the catalogue", async () => {
  const { fp, db } = setup();
  const r = await fp.addProducts({ productIds: [3, 1, 2] });
  assert.deepEqual(r.added, [3, 1, 2]); assert.deepEqual(r.skipped, []);
  const live = await fp.listLive();
  assert.deepEqual(live.picks.map(p => [p.productId, p.name, p.price]), [[3, "10,000mAh Power Bank", 17.99], [1, "Ground Crayfish, 200g", 4.5], [2, "Titus Fish, pack of 3", 8.99]]);
  assert.equal(live.picks[0].old, 21.99);
  assert.equal(Object.keys(db.state.fast_picks[0]).some(k => /price|name/.test(k)), false, "no copy of product data is stored");
  db.state.products.find(p => p.id === 1).price = "5.25"; // admin edits price in the catalogue
  assert.equal((await fp.listLive()).picks.find(p => p.productId === 1).price, 5.25, "price change is reflected at once");
});
test("add: duplicates (within one request and across requests) and unknown products are skipped, never duplicated", async () => {
  const { fp, db } = setup();
  await fp.addProducts({ productIds: [1, 2] });
  const r = await fp.addProducts({ productIds: [2, 3, 3, 999] });
  assert.deepEqual(r.added, [3]);
  assert.deepEqual(r.skipped.sort((a, b) => a.productId - b.productId), [{ productId: 2, reason: "already_added" }, { productId: 999, reason: "not_found" }]);
  assert.equal(db.state.fast_picks.length, 3);
  assert.deepEqual(db.state.fast_picks.map(f => f.display_order), [1, 2, 3]);
  const racing = await Promise.all([fp.addProducts({ productIds: [4] }), fp.addProducts({ productIds: [4] })]);
  assert.equal(racing.flatMap(x => x.added).length, 1, "two admins adding the same product at once -> one row");
  assert.equal(db.state.fast_picks.filter(f => f.product_id === 4).length, 1);
});
test("add: validation messages", async () => {
  const { fp } = setup();
  for (const [body, re] of [[undefined, /at least one/], [{}, /at least one/], [{ productIds: [] }, /at least one/], [{ productIds: ["x"] }, /invalid/], [{ productIds: [1.5] }, /invalid/], [{ productIds: [-1] }, /invalid/],
    [{ productIds: Array.from({ length: 101 }, (_, i) => i + 1) }, /at most/], [{ productIds: [1], isActive: "yes" }, /true or false/], [{ productIds: [1], startAt: "soon" }, /Start date/],
    [{ productIds: [1], startAt: "2026-07-02T10:00", endAt: "2026-07-02T09:00" }, /after the start/], [{ productIds: [1], endAt: "2026-07-02T10:00", startAt: "2026-07-02T10:00" }, /after the start/]])
    assert.match((await fp.addProducts(body)).error, re, JSON.stringify(body)?.slice(0, 50));
});

// ------------------------------------------------------------ scheduling
test("schedule: scheduled pick appears at its start time and disappears at its end, with nothing deleted", async () => {
  const { fp, clock, db } = setup({ now: "2026-07-01T12:00:00Z" }); // 13:00 BST
  await fp.addProducts({ productIds: [1] });                                                   // always on
  await fp.addProducts({ productIds: [2], startAt: "2026-07-02T09:00", endAt: "2026-07-02T17:00" }); // tomorrow 09:00-17:00 London
  const ids = async () => (await fp.listLive()).picks.map(p => p.productId);
  assert.deepEqual(await ids(), [1]);
  assert.equal((await fp.listLive()).nextChangeAt, "2026-07-02T08:00:00.000Z", "clients are told exactly when to look again");
  clock.t = new Date("2026-07-02T07:59:59Z"); assert.deepEqual(await ids(), [1]);
  clock.t = new Date("2026-07-02T08:00:00Z"); assert.deepEqual(await ids(), [1, 2]);
  assert.equal((await fp.listLive()).nextChangeAt, "2026-07-02T16:00:00.000Z");
  clock.t = new Date("2026-07-02T16:00:00Z"); assert.deepEqual(await ids(), [1]);
  clock.t = new Date("2027-01-01T00:00:00Z"); assert.deepEqual(await ids(), [1]);
  assert.equal((await fp.listLive()).nextChangeAt, null);
  assert.equal(db.state.fast_picks.length, 2, "expired pick is still in the database");
  const admin = await fp.listAdmin();
  assert.equal(admin.picks.find(p => p.productId === 2).state, "expired");
  assert.equal(admin.picks.find(p => p.productId === 2).startLocal, "2026-07-02T09:00", "admin sees the wall-clock time they typed");
});
test("schedule: the same wall-clock time in winter maps to a different UTC instant (single configured timezone)", async () => {
  const { fp, db } = setup({ now: "2026-12-01T00:00:00Z" });
  await fp.addProducts({ productIds: [1], startAt: "2026-12-02T09:00" });
  assert.equal(new Date(db.state.fast_picks[0].start_at).toISOString(), "2026-12-02T09:00:00.000Z");
  const other = setup({ tz: "Africa/Lagos" }); await other.fp.addProducts({ productIds: [1], startAt: "2026-12-02T09:00" });
  assert.equal(new Date(other.db.state.fast_picks[0].start_at).toISOString(), "2026-12-02T08:00:00.000Z", "FAST_PICKS_TIMEZONE is honoured");
  assert.equal(createFastPicks({ db, timezone: "Not/AZone", logger: quiet }).timezone(), "Europe/London", "bad timezone falls back safely");
});
test("deactivate / reactivate: manual control at any time, schedule preserved", async () => {
  const { fp, clock, db } = setup();
  await fp.addProducts({ productIds: [1, 2], endAt: "2026-07-05T10:00" });
  await fp.updatePick(1, { isActive: false });
  assert.deepEqual((await fp.listLive()).picks.map(p => p.productId), [2]);
  assert.equal((await fp.listAdmin()).picks[0].state, "inactive");
  await fp.updatePick(1, { isActive: true });
  assert.deepEqual((await fp.listLive()).picks.map(p => p.productId), [1, 2]);
  assert.ok(db.state.fast_picks[0].end_at, "end date untouched by toggling");
  clock.t = new Date("2026-07-06T00:00:00Z"); assert.deepEqual((await fp.listLive()).picks, []);
});
test("update: edit schedule, clear it, validate against the existing other bound", async () => {
  const { fp, db } = setup();
  await fp.addProducts({ productIds: [1], startAt: "2026-07-10T09:00" });
  assert.match((await fp.updatePick(1, { endAt: "2026-07-10T08:00" })).error, /after the start/, "end checked against the stored start");
  assert.equal((await fp.updatePick(1, { endAt: "2026-07-12T18:00" })).ok, true);
  assert.equal((await fp.updatePick(1, { startAt: null, endAt: "" })).ok, true);
  assert.deepEqual([db.state.fast_picks[0].start_at, db.state.fast_picks[0].end_at], [null, null]);
  assert.match((await fp.updatePick(1, {})).error, /Nothing to update/);
  assert.match((await fp.updatePick(1, { isActive: 1 })).error, /true or false/);
  assert.equal((await fp.updatePick(77, { isActive: false })).notFound, true);
});
test("date lookup: which picks are live at any moment on a given local calendar day", async () => {
  const { fp } = setup();
  await fp.addProducts({ productIds: [1] });
  await fp.addProducts({ productIds: [2], startAt: "2026-07-10T00:00", endAt: "2026-07-11T00:00" });
  await fp.addProducts({ productIds: [3], startAt: "2026-07-11T00:00" });
  await fp.addProducts({ productIds: [4], isActive: false });
  const on = async d => (await fp.listAdmin({ date: d })).picks.map(p => p.productId);
  assert.deepEqual(await on("2026-07-09"), [1]);
  assert.deepEqual(await on("2026-07-10"), [1, 2], "ends exactly at midnight: not shown on the 11th");
  assert.deepEqual(await on("2026-07-11"), [1, 3]);
  assert.match((await fp.listAdmin({ date: "11/07/2026" })).error, /Date must look like/);
});

// ------------------------------------------------------------ order / remove / catalogue interplay
test("reorder: new order is saved atomically; stale or partial lists are refused", async () => {
  const { fp } = setup();
  await fp.addProducts({ productIds: [1, 2, 3] });
  assert.equal((await fp.reorder({ productIds: [3, 1, 2] })).ok, true);
  assert.deepEqual((await fp.listLive()).picks.map(p => p.productId), [3, 1, 2]);
  assert.equal((await fp.reorder({ productIds: [1, 2] })).conflict, true, "missing one");
  assert.equal((await fp.reorder({ productIds: [1, 2, 3, 4] })).conflict, true, "extra one");
  assert.match((await fp.reorder({ productIds: [1, 1, 2] })).error, /repeated/);
  assert.match((await fp.reorder({ productIds: "1,2,3" })).error, /full list/);
  assert.deepEqual((await fp.listLive()).picks.map(p => p.productId), [3, 1, 2], "unchanged after refusals");
  await fp.addProducts({ productIds: [4] });
  assert.deepEqual((await fp.listLive()).picks.map(p => p.productId), [3, 1, 2, 4], "new picks go to the end");
});
test("remove: deletes only the pick, not the product; removing twice is a clean 404-style result", async () => {
  const { fp, db } = setup();
  await fp.addProducts({ productIds: [1, 2] });
  assert.equal((await fp.removePick(1)).ok, true);
  assert.equal(db.state.products.some(p => p.id === 1), true, "catalogue product untouched");
  assert.equal((await fp.removePick(1)).notFound, true);
  assert.equal((await fp.addProducts({ productIds: [1] })).added[0], 1, "can be added again afterwards");
});
test("deleted catalogue product disappears from fast picks (no orphan can reach customers)", async () => {
  const { fp, db } = setup();
  await fp.addProducts({ productIds: [1, 2] });
  db.deleteProduct(2);
  assert.deepEqual((await fp.listLive()).picks.map(p => p.productId), [1]);
  assert.equal((await fp.listAdmin()).picks.length, 1);
});
test("sold-out products are shown as unavailable (so they can't be bought) and flagged to the admin", async () => {
  const { fp } = setup();
  await fp.addProducts({ productIds: [5, 1] });
  const live = (await fp.listLive()).picks;
  assert.equal(live.find(p => p.productId === 5).available, false);
  assert.equal(live.find(p => p.productId === 1).available, true);
  assert.equal((await fp.listAdmin()).picks.find(p => p.productId === 5).product.available, false);
});

// ------------------------------------------------------------ HTTP + security
test("API security: customers/anonymous can only read live picks; every write needs the admin session", async () => {
  const ctx = setup(); const api = await startApi(ctx);
  try {
    await ctx.fp.addProducts({ productIds: [1, 2], isActive: true });
    await ctx.fp.addProducts({ productIds: [3], isActive: false });
    await ctx.fp.addProducts({ productIds: [4], startAt: "2027-01-01T09:00" });
    const pub = await api.call("GET", "/api/fast-picks");
    assert.equal(pub.status, 200); assert.equal(pub.cache, "no-store");
    assert.deepEqual(pub.json.picks.map(p => p.productId), [1, 2], "inactive and not-yet-started picks are never exposed");
    for (const p of pub.json.picks) assert.deepEqual(Object.keys(p).sort(), ["available", "category", "image", "name", "order", "price", "productId"], "no admin fields in the public payload");
    assert.equal((await api.call("GET", "/api/fast-picks?date=2027-01-01")).json.picks.length, 2, "customers cannot peek at future schedules via ?date");
    const attempts = [["GET", "/api/admin/fast-picks"], ["POST", "/api/admin/fast-picks", { productIds: [5] }], ["PATCH", "/api/admin/fast-picks/1", { isActive: false }], ["DELETE", "/api/admin/fast-picks/1"], ["PUT", "/api/admin/fast-picks/order", { productIds: [2, 1, 3, 4] }]];
    for (const [m, u, b] of attempts) assert.equal((await api.call(m, u, { body: b })).status, 401, `${m} ${u}`);
    assert.equal(ctx.db.state.fast_picks.length, 4, "nothing changed");
    assert.equal(ctx.events.length, 0, "no broadcast from rejected calls");
  } finally { await api.close(); }
});
test("admin API: full lifecycle with validation codes and live-update broadcasts", async () => {
  const ctx = setup(); const api = await startApi(ctx);
  try {
    const A = { admin: true };
    assert.equal((await api.call("GET", "/api/fast-picks")).json.picks.length, 0, "empty state");
    const add = await api.call("POST", "/api/admin/fast-picks", { ...A, body: { productIds: [1, 2, 3] } });
    assert.equal(add.status, 201); assert.deepEqual(add.json.added, [1, 2, 3]);
    const dup = await api.call("POST", "/api/admin/fast-picks", { ...A, body: { productIds: [1] } });
    assert.equal(dup.status, 200); assert.deepEqual(dup.json.skipped, [{ productId: 1, reason: "already_added" }]);
    assert.equal((await api.call("POST", "/api/admin/fast-picks", { ...A, body: { productIds: ["abc"] } })).status, 400);
    assert.equal((await api.call("PATCH", "/api/admin/fast-picks/abc", { ...A, body: { isActive: false } })).status, 400);
    assert.equal((await api.call("PATCH", "/api/admin/fast-picks/42", { ...A, body: { isActive: false } })).status, 404);
    assert.equal((await api.call("PATCH", "/api/admin/fast-picks/2", { ...A, body: { isActive: false } })).status, 200);
    assert.equal((await api.call("PUT", "/api/admin/fast-picks/order", { ...A, body: { productIds: [3, 2, 1] } })).status, 200);
    assert.equal((await api.call("PUT", "/api/admin/fast-picks/order", { ...A, body: { productIds: [3, 1] } })).status, 409);
    assert.deepEqual((await api.call("GET", "/api/fast-picks")).json.picks.map(p => p.productId), [3, 1]);
    const list = await api.call("GET", "/api/admin/fast-picks", A);
    assert.deepEqual(list.json.counts, { total: 3, live: 2, scheduled: 0, expired: 0, inactive: 1 });
    assert.equal(list.json.timezone, "Europe/London");
    assert.equal((await api.call("GET", "/api/admin/fast-picks?date=bad", A)).status, 400);
    assert.equal((await api.call("DELETE", "/api/admin/fast-picks/3", A)).status, 200);
    assert.equal((await api.call("DELETE", "/api/admin/fast-picks/3", A)).status, 404);
    assert.deepEqual(ctx.events.map(e => e[1].type), ["added", "updated", "reordered", "removed"], "storefronts are pushed a refresh on every successful change (and only then)");
    assert.ok(ctx.events.every(e => e[0] === "fast-picks-updated"));
  } finally { await api.close(); }
});
test("if the table is unavailable the public endpoint answers 503 rather than showing stale or wrong data", async () => {
  const db = createFakeDb({ products: PRODUCTS });
  const fp = createFastPicks({ db, logger: quiet }); // schema never marked ready
  const api = await startApi({ fp });
  try { assert.equal((await api.call("GET", "/api/fast-picks")).status, 503); assert.equal((await api.call("GET", "/api/admin/fast-picks", { admin: true })).status, 503); }
  finally { await api.close(); }
});

// ------------------------------------------------------------ wiring regressions
test("server wiring: schema at start-up, routes mounted behind the existing admin guard, live push channel", () => {
  const server = read("server.js");
  assert.match(server, /fastPicks\.mount\(app, \{ requireAdmin \}\)/);
  assert.match(server, /fastPicks\.ensureSchema\(\)/);
  assert.match(server, /function broadcastEvent\(name, payload\)/);
  const mod = read("fast-picks.js");
  for (const route of ['app.get("/api/fast-picks"', 'app.get("/api/admin/fast-picks"', 'app.post("/api/admin/fast-picks"', 'app.put("/api/admin/fast-picks/order"', 'app.patch("/api/admin/fast-picks/:productId"', 'app.delete("/api/admin/fast-picks/:productId"'])
    assert.ok(mod.includes(route), route);
  for (const m of mod.match(/app\.(post|put|patch|delete)\([^\n]*/g)) assert.match(m, /requireAdmin/, m);
});
test("storefront and app read the shared API; no hard-coded picks remain", () => {
  const html = read("public/index.html"), app = read("mobile/App.tsx");
  assert.doesNotMatch(html, /class="stall-row"><span>/, "static sample rows removed from the homepage");
  assert.match(html, /fetch\("\/api\/fast-picks"/); assert.match(html, /fast-picks-updated/);
  assert.doesNotMatch(app, /\[1,27,8,17,28,13,9,32\]/, "hard-coded product ids removed from the app");
  assert.match(app, /api\('\/api\/fast-picks'(?:,\{cache:'no-store'\})?\)/);
});
