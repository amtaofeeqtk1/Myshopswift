"use strict";

// End-to-end check of server hardening: security headers, JSON error handling for unreadable or
// oversized request bodies, and async handler failures returning a clean 500 instead of hanging.
//   node tests/e2e-hardening.js
// Runs the REAL server.js against in-memory stand-ins for PostgreSQL and Cloudinary (real .env blocked).
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const Module = require("module");
const path = require("path");
const { newState, makeDb } = require("./helpers/fake-image-db");

const PORT = Number(process.env.E2E_PORT || 38126);
const BASE = `http://127.0.0.1:${PORT}`;
const SERVE = process.argv.includes("--serve");
const NO_CLD = process.argv.includes("--no-cloudinary");
const SECRET = "test-api-secret-DO-NOT-LEAK";
process.env.NODE_ENV = "development";
Object.assign(process.env, { DATABASE_URL: "postgres://fake/fake", PORT: String(PORT), PUBLIC_URL: `http://127.0.0.1:${PORT}` });
for (const k of ["SMTP_HOST", "SMTP_USER", "SMTP_PASS", "OPENAI_API_KEY", "STRIPE_SECRET_KEY", "TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET", "CLOUDINARY_FOLDER"]) delete process.env[k];
if (!NO_CLD) Object.assign(process.env, { CLOUDINARY_CLOUD_NAME: "demo-cloud", CLOUDINARY_API_KEY: "123456789012345", CLOUDINARY_API_SECRET: SECRET });

// ---------------- fixtures ----------------
const FX = process.env.FIXTURES || "/nonexistent";
const zlib = require("zlib");
function tinyPng() {
  const crc = b => { let c, t = []; for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } let r = 0xffffffff; for (const x of b) r = t[(r ^ x) & 0xff] ^ (r >>> 8); return (r ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(Buffer.from([0, 255, 0, 0]))), chunk("IEND", Buffer.alloc(0))]);
}
const SYNTH = {
  "small.png": () => tinyPng(),
  "small.jpg": () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), Buffer.from("JFIF\0"), crypto.randomBytes(300), Buffer.from([0xff, 0xd9])]),
  "small.webp": () => Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WEBPVP8 "), crypto.randomBytes(300)]),
  "small.gif": () => Buffer.concat([Buffer.from("GIF89a"), crypto.randomBytes(200)]),
  "fake.png": () => Buffer.from("<html><script>alert(1)</script></html>".repeat(50)),
  "notes.txt": () => Buffer.from("hello".repeat(100)),
  "pic.gif": () => Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(200)]),
  "vector.svg": () => Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
  "huge.jpg": () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(5 * 1024 * 1024 + 10)])
};
const synthCache = {};
const fixture = n => { const f = path.join(FX, n); return fs.existsSync(f) ? fs.readFileSync(f) : (synthCache[n] = synthCache[n] || SYNTH[n]()); };

// ---------------- fake PostgreSQL ----------------
const state = newState();
const LEGACY_PRODUCT_ID = "11111111-1111-4111-8111-111111111111";
const LEGACY_FLYER_ID = "22222222-2222-4222-8222-222222222222";
const legacyBytes = fixture("small.jpg"), legacyFlyerBytes = fixture("small.gif");
state.productImages.set(LEGACY_PRODUCT_ID, { id: LEGACY_PRODUCT_ID, mime_type: "image/jpeg", size_bytes: legacyBytes.length, image_data: legacyBytes, created_at: 1 });
state.flyers.set(LEGACY_FLYER_ID, { id: LEGACY_FLYER_ID, original_name: "old.gif", mime_type: "image/gif", image_data: legacyFlyerBytes, image_url: null, display_order: 0, created_at: new Date().toISOString() });
const store = {
  categories: [{ id: "gadgets", name: "Gadgets", icon: "", image: "assets/categories/gadgets.jpeg" }],
  productVariations: [],
  products: [
    { id: 1, name: "Rice", category: "Gadgets", price: "10.00", old_price: null, icon: "", tag: "", image: "assets/products/legacy-rice.jpg", description: "", brands: [] },
    { id: 2, name: "Beans", category: "Gadgets", price: "4.00", old_price: null, icon: "", tag: "", image: `/uploads/products/${LEGACY_PRODUCT_ID}.jpg`, description: "", brands: [] }
  ]
};
const norm = s => s.replace(/\s+/g, " ").trim();
async function otherQuery(sql, params = []) {
  const q = norm(sql);
  if (q.startsWith("SELECT NOW()")) return { rows: [{}] };
  if (q.includes("CREATE TABLE IF NOT EXISTS") || /^(CREATE (UNIQUE )?INDEX|ALTER TABLE)/.test(q)) return { rows: [] };
  if (q.startsWith("SELECT * FROM categories")) return { rows: store.categories.map(c => ({ ...c })) };
  if (q.startsWith("SELECT * FROM products")) return { rows: store.products.map(p => ({ ...p })) };
  if (q.startsWith("SELECT * FROM product_variations")) return { rows: store.productVariations.map(v=>({...v})) };
  if (q.startsWith("SELECT product_id,enabled,unit,unit_price,stock_quantity,min_quantity,step_quantity FROM product_custom_quantities")) return { rows: [] };
  if (q.startsWith("SELECT token FROM admin_sessions")) return { rows: params[0] === "admintoken" ? [{ token: "admintoken" }] : [] };
  if (q.includes("FROM sessions s JOIN users u")) return { rows: params[0] === "usertoken" ? [{ id: "u1", name: "Cust", email: "c@x.com", phone: "", email_verified: true, created_at: new Date() }] : [] };
  if (q.startsWith("DELETE FROM categories WHERE id != ALL")) { store.categories = store.categories.filter(c => params[0].includes(c.id)); return { rows: [] }; }
  if (q.startsWith("DELETE FROM products WHERE id != ALL")) { store.products = store.products.filter(p => params[0].includes(p.id)); return { rows: [] }; }
  if (q.startsWith("DELETE FROM product_variations WHERE product_id = $1")) { store.productVariations=store.productVariations.filter(v=>v.product_id!==params[0]);return {rows:[]}; }
  if (q.startsWith("INSERT INTO categories")) {
    const [id, name, icon, image] = params; const i = store.categories.findIndex(c => c.id === id);
    const row = { id, name, icon, image }; if (i >= 0) store.categories[i] = row; else store.categories.push(row); return { rows: [] };
  }
  if (q.startsWith("INSERT INTO products")) {
    const [id, name, category, price, old_price, icon, tag, image, description, brands, available] = params;
    const row = { id, name, category, price: String(price), old_price, icon, tag, image, description, brands: JSON.parse(brands), available:available!==false };
    const i = store.products.findIndex(p => p.id === id); if (i >= 0) store.products[i] = row; else store.products.push(row); return { rows: [] };
  }
  if (q.startsWith("INSERT INTO product_variations")) { const [id,product_id,size_name,price,stock_quantity,available]=params;store.productVariations.push({id,product_id,size_name,price,stock_quantity,available});return {rows:[]}; }
  if (q.startsWith("SELECT setval(pg_get_serial_sequence('product_variations'")) return {rows:[]};
  throw new Error("fake db: unmocked SQL: " + q.slice(0, 100));
}
const fakeDb = makeDb(state, otherQuery);
class FakePool { query(...a) { return fakeDb.query(...a); } connect() { return fakeDb.connect(); } }

// ---------------- fake Cloudinary ----------------
// Written independently of cloudinary.js (so a bug there can't fool the test):
// Cloudinary's documented rule — sort params, join name=value with &, append the secret, SHA-1.
function independentSignature(params) {
  const str = Object.keys(params).sort().map(k => k + "=" + params[k]).join("&");
  return crypto.createHash("sha1").update(str + SECRET).digest("hex");
}
const cloud = { assets: new Map(), uploads: [], other: [], mode: "ok", n: 0 };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.startsWith("https://api.cloudinary.com/")) {
    if (!u.endsWith("/image/upload")) { cloud.other.push(u); return { ok: false, status: 404, json: async () => ({}) }; }
    const fields = {}; for (const [k, v] of init.body.entries()) fields[k] = v;
    cloud.uploads.push(fields);
    if (cloud.mode === "down") return { ok: false, status: 503, json: async () => ({ error: { message: "service unavailable" } }) };
    if (cloud.mode === "auth") return { ok: false, status: 401, json: async () => ({ error: { message: "Invalid Signature deadbeef. String to sign - 'public_id=x'" } }) };
    const { signature, api_key, file, ...signed } = fields;
    if (!u.includes("/demo-cloud/") || api_key !== "123456789012345" || signature !== independentSignature(signed)) {
      return { ok: false, status: 401, json: async () => ({ error: { message: "Invalid Signature" } }) };
    }
    const buf = Buffer.from(await file.arrayBuffer());
    const existing = cloud.assets.has(signed.public_id);
    if (!existing) {
      const ext = signed.allowed_formats.includes("gif") && buf.slice(0, 3).toString() === "GIF" ? "gif" : buf[0] === 0x89 ? "png" : buf[0] === 0xff ? "jpg" : "webp";
      cloud.assets.set(signed.public_id, { buf, url: `https://res.cloudinary.com/demo-cloud/image/upload/v${1700000000 + (++cloud.n)}/${signed.public_id}.${ext}` });
    }
    const a = cloud.assets.get(signed.public_id);
    return { ok: true, status: 200, json: async () => ({ public_id: signed.public_id, secure_url: a.url, bytes: a.buf.length, format: "jpg", width: 800, height: 600, existing }) };
  }
  return realFetch(url, init);
};

const origLoad = Module._load;
Module._load = function (request, parent) {
  if (request === "dotenv") return { config() { return {}; } };
  if (request === "pg") return { Pool: FakePool };
  return origLoad.apply(this, arguments);
};

const logs = [];
if (!SERVE) for (const k of ["log", "warn", "error"]) console[k] = (...a) => logs.push(a.join(" "));
const out = (...a) => process.stdout.write(a.join(" ") + "\n");

const sleep = ms => new Promise(r => setTimeout(r, ms));
const customer = { Cookie: "session=usertoken", "Content-Type": "application/json" };
let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; out("  ok  -", name); } catch (e) { failed++; out("  FAIL-", name, "\n       ", String(e && e.message || e).split("\n").slice(0, 6).join("\n        ")); }
}
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("request hung for " + ms + "ms")), ms))]);

(async () => {
  require("../server.js");
  for (let i = 0; i < 50; i++) { try { if ((await fetch(BASE + "/api/health")).ok) break; } catch (e) { /* */ } await sleep(100); }
  out("\nServer hardening — end to end\n");

  await step("every response carries the baseline security headers (API, pages, static files)", async () => {
    for (const p of ["/api/health", "/admin.html", "/index.html", "/assets/site.css", "/no-such-page"]) {
      const r = await fetch(BASE + p);
      assert.equal(r.headers.get("x-content-type-options"), "nosniff", p);
      assert.equal(r.headers.get("x-frame-options"), "SAMEORIGIN", p);
      assert.equal(r.headers.get("referrer-policy"), "strict-origin-when-cross-origin", p);
    }
  });

  await step("malformed JSON body gets a JSON 400 (not an HTML error page) and no stack trace", async () => {
    const r = await fetch(BASE + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not json" });
    assert.equal(r.status, 400);
    assert.match(r.headers.get("content-type"), /application\/json/);
    const text = await r.text();
    assert.deepEqual(JSON.parse(text), { error: "The request could not be read" });
    assert.ok(!/SyntaxError|node_modules|at /.test(text));
  });

  await step("an oversized JSON body gets a JSON 413", async () => {
    const r = await fetch(BASE + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ x: "a".repeat(2.2 * 1024 * 1024) }) });
    assert.equal(r.status, 413);
    assert.deepEqual(await r.json(), { error: "That request is too large" });
  });

  await step("database failure inside an async handler (outside its try/catch) returns a prompt JSON 500, not a hang", async () => {
    state.failQueries = q => (q.includes("newsletter_subscribers s LEFT JOIN newsletter_suppressions") ? new Error("db down: secret-detail") : null);
    const body = { items: [{ productId: 1, qty: 1 }], paymentMethod: "points", phone: "07123456789", newsletterCouponCode: "SWIFT5-AAAAAAAAAA",
      address: { line1: "1 High St", city: "London", postcode: "E1 6AN" } };
    const r = await withTimeout(fetch(BASE + "/api/orders", { method: "POST", headers: customer, body: JSON.stringify(body) }), 4000);
    state.failQueries = null;
    assert.equal(r.status, 500);
    const text = await r.text();
    assert.deepEqual(JSON.parse(text), { error: "Something went wrong — please try again" });
    assert.ok(!text.includes("secret-detail"), "internal error text never reaches the browser");
    assert.ok(logs.some(l => l.includes("Unhandled error on POST /api/orders")), "the failure is logged for the operator");
    assert.equal((await fetch(BASE + "/api/health")).status, 200, "server still healthy");
  });

  await step("normal behaviour is unchanged: validation errors and auth still answer as before", async () => {
    const empty = await fetch(BASE + "/api/orders", { method: "POST", headers: customer, body: JSON.stringify({ items: [] }) });
    assert.equal(empty.status, 400); assert.deepEqual(await empty.json(), { error: "Your basket is empty" });
    assert.equal((await fetch(BASE + "/api/orders", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 401);
    assert.equal((await fetch(BASE + "/api/orders/mine")).status, 401);
    assert.equal((await fetch(BASE + "/api/admin/newsletter/overview")).status, 401);
  });

  out(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch(e => { out("HARNESS ERROR:", e && e.stack || e); process.exit(2); });
