"use strict";

// End-to-end check of the newsletter promotional-image upload (admin device upload -> existing
// Cloudinary service -> campaign preview / email HTML).
//   node tests/e2e-newsletter-image.js
//
// Runs the REAL server.js against in-memory stand-ins for PostgreSQL and for Cloudinary's upload API
// (which verifies each request's signature), with the real .env blocked. No email is sent.
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const Module = require("module");
const path = require("path");
const { newState, makeDb } = require("./helpers/fake-image-db");

const PORT = Number(process.env.E2E_PORT || 38125);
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
  if (q.startsWith("SELECT token FROM admin_sessions")) return { rows: params[0] === "admintoken" ? [{ token: "admintoken" }] : [] };
  if (q.includes("FROM sessions s JOIN users u")) return { rows: params[0] === "usertoken" ? [{ id: "u1", name: "Cust", email: "c@x.com", phone: "", email_verified: true, created_at: new Date() }] : [] };
  if (q.startsWith("DELETE FROM categories WHERE id != ALL")) { store.categories = store.categories.filter(c => params[0].includes(c.id)); return { rows: [] }; }
  if (q.startsWith("DELETE FROM products WHERE id != ALL")) { store.products = store.products.filter(p => params[0].includes(p.id)); return { rows: [] }; }
  if (q.startsWith("INSERT INTO categories")) {
    const [id, name, icon, image] = params; const i = store.categories.findIndex(c => c.id === id);
    const row = { id, name, icon, image }; if (i >= 0) store.categories[i] = row; else store.categories.push(row); return { rows: [] };
  }
  if (q.startsWith("INSERT INTO products")) {
    const [id, name, category, price, old_price, icon, tag, image, description, brands, available, variations, hasAvailability, hasVariations] = params;
    const i = store.products.findIndex(p => p.id === id), old=i>=0?store.products[i]:null;
    const row = { id, name, category, price: String(price), old_price, icon, tag, image, description, brands: JSON.parse(brands), available:hasAvailability?available!==false:old?.available!==false, variations:hasVariations?JSON.parse(variations):old?.variations||[] };
    if (i >= 0) store.products[i] = row; else store.products.push(row); return { rows: [] };
  }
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
const admin = { Cookie: "admin_session=admintoken" };
const customer = { Cookie: "session=usertoken" };
async function postImage(buf, filename, type, { headers = admin, field = "image" } = {}) {
  const fd = new FormData(); fd.append(field, new Blob([buf], { type }), filename);
  const res = await fetch(BASE + "/api/admin/newsletter/images", { method: "POST", headers, body: fd });
  const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch (e) { /* */ }
  return { status: res.status, json, text };
}
async function preview(body, headers = admin) {
  const res = await fetch(BASE + "/api/admin/newsletter/preview", { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch (e) { /* */ }
  return { status: res.status, json, text };
}
const campaign = extra => ({ name: "Dec", subject: "Hello", heading: "Big <Sale>", message: "Hi **there**", ...extra });
const NL_URL = /^https:\/\/res\.cloudinary\.com\/demo-cloud\/image\/upload\/v\d+\/myshopswift\/newsletter\/[0-9a-f-]{36}\.(jpg|png|webp)$/;

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; out("  ok  -", name); } catch (e) { failed++; out("  FAIL-", name, "\n       ", String(e && e.message || e).split("\n").slice(0, 6).join("\n        ")); }
}

(async () => {
  require("../server.js");
  for (let i = 0; i < 50; i++) { try { if ((await fetch(BASE + "/api/health")).ok) break; } catch (e) { /* */ } await sleep(100); }
  if (SERVE) { out(`SERVING on ${BASE} (admin cookie: admin_session=admintoken)`); return; }
  out("\nNewsletter promotional image upload — end to end\n");

  await step("upload is admin-only: anonymous and customers are refused and nothing reaches Cloudinary", async () => {
    assert.equal((await postImage(fixture("small.jpg"), "a.jpg", "image/jpeg", { headers: {} })).status, 401);
    assert.equal((await postImage(fixture("small.jpg"), "a.jpg", "image/jpeg", { headers: customer })).status, 401);
    assert.equal(cloud.uploads.length, 0);
  });

  let jpgUrl, pngUrl, webpUrl;
  await step("admin uploads JPG, PNG and WebP: https Cloudinary URL in the newsletter folder, signed, secret never sent", async () => {
    const j = await postImage(fixture("small.jpg"), "Promo (1).JPEG", "image/jpeg");
    const p = await postImage(fixture("small.png"), "promo.png", "image/png");
    const w = await postImage(fixture("small.webp"), "promo.webp", "image/webp");
    for (const r of [j, p, w]) assert.equal(r.status, 201, r.text);
    [jpgUrl, pngUrl, webpUrl] = [j.json.url, p.json.url, w.json.url];
    for (const u of [jpgUrl, pngUrl, webpUrl]) assert.match(u, NL_URL);
    assert.equal(new Set([jpgUrl, pngUrl, webpUrl]).size, 3);
    for (const f of cloud.uploads) {
      assert.match(f.public_id, /^myshopswift\/newsletter\/[0-9a-f-]{36}$/);
      assert.equal(f.overwrite, "false"); assert.equal(f.allowed_formats, "jpg,png,webp");
      assert.ok(!Object.values(f).some(v => typeof v === "string" && v.includes(SECRET)));
    }
    assert.equal(state.productImages.size, 1, "no image bytes added to PostgreSQL");
    assert.ok([...state.assets.values()].filter(a => a.kind === "newsletter").length === 3, "metadata recorded with kind=newsletter");
  });

  await step("invalid files are rejected on the server and never forwarded to Cloudinary", async () => {
    const before = cloud.uploads.length;
    const cases = [
      [fixture("fake.png"), "evil.png", "image/png", /isn't a valid JPG, PNG or WebP/],
      [fixture("notes.txt"), "notes.txt", "text/plain", /Only JPG, PNG or WebP/],
      [fixture("pic.gif"), "pic.gif", "image/gif", /Only JPG, PNG or WebP/],
      [fixture("vector.svg"), "v.svg", "image/svg+xml", /Only JPG, PNG or WebP/],
      [fixture("vector.svg"), "v.png", "application/octet-stream", /isn't a valid JPG, PNG or WebP/],
      [Buffer.alloc(0), "empty.jpg", "image/jpeg", /./]
    ];
    for (const [buf, name, type, msg] of cases) { const r = await postImage(buf, name, type); assert.equal(r.status, 400, name + r.text); assert.match(r.json.error, msg, name); }
    const huge = await postImage(fixture("huge.jpg"), "huge.jpg", "image/jpeg");
    assert.equal(huge.status, 400); assert.match(huge.json.error, /larger than 5MB/);
    assert.equal((await postImage(fixture("small.jpg"), "a.jpg", "image/jpeg", { field: "wrong" })).status, 400);
    assert.equal(cloud.uploads.length, before);
  });

  await step("Cloudinary outage and rejected credentials give clear errors without provider internals; recovers afterwards", async () => {
    cloud.mode = "down";
    let r = await postImage(fixture("small.jpg"), "a.jpg", "image/jpeg");
    assert.equal(r.status, 502); assert.match(r.json.error, /having problems/);
    cloud.mode = "auth";
    r = await postImage(fixture("small.jpg"), "a.jpg", "image/jpeg");
    assert.equal(r.status, 502); assert.ok(!/String to sign|deadbeef|public_id=|test-api-secret/.test(r.text));
    cloud.mode = "ok";
    assert.equal((await postImage(fixture("small.jpg"), "a.jpg", "image/jpeg")).status, 201);
  });

  await step("preview includes the uploaded image: https, responsive, resized for email, WebP delivered as JPG", async () => {
    const p = await preview(campaign({ bannerUrl: pngUrl }));
    assert.equal(p.status, 200, p.text);
    const m = /<img src="([^"]+)" alt="([^"]*)"([^>]*)>/.exec(p.json.html);
    assert.ok(m, "img tag present");
    assert.ok(m[1].startsWith("https://res.cloudinary.com/demo-cloud/image/upload/q_auto,c_limit,w_1200/v"), m[1]);
    assert.ok(m[1].endsWith(pngUrl.split("/upload/")[1]));
    assert.equal(m[2], "Big &lt;Sale&gt;", "alt text is the escaped heading");
    assert.match(m[3], /width:100%/); assert.match(m[3], /max-width:100%/); assert.match(m[3], /height:auto/);
    const w = await preview(campaign({ bannerUrl: webpUrl }));
    assert.match(w.json.html, /image\/upload\/f_jpg,q_auto,c_limit,w_1200\/v\d+\//);
    assert.ok(!(await preview(campaign({}))).json.html.includes("<img"), "no image when none chosen");
  });

  await step("existing manually-entered image URLs still work exactly as before", async () => {
    const manual = "https://example.com/banners/spring.jpg?size=large&v=2";
    const p = await preview(campaign({ bannerUrl: manual }));
    assert.equal(p.status, 200);
    assert.ok(p.json.html.includes('src="https://example.com/banners/spring.jpg?size=large&amp;v=2"'), "used unchanged, attribute-escaped");
    const http = await preview(campaign({ bannerUrl: "http://example.com/a.png" }));
    assert.equal(http.status, 200);
  });

  await step("unsafe image values are rejected and cannot break out of the email HTML", async () => {
    for (const bad of ["javascript:alert(1)", "data:image/png;base64,AAAA", "ftp://x/y.png", "not a url", { a: 1 }, "https://x.com/" + "a".repeat(1100)]) {
      const r = await preview(campaign({ bannerUrl: bad }));
      assert.equal(r.status, 400, JSON.stringify(bad).slice(0, 40));
    }
    const p = await preview(campaign({ bannerUrl: 'https://example.com/a.png?x="onerror="alert(1)' }));
    assert.equal(p.status, 200);
    assert.ok(!/onerror="alert/.test(p.json.html), "quote cannot close the src attribute");
    assert.equal((await preview(campaign({ bannerUrl: jpgUrl }), {})).status, 401, "preview still admin-only");
  });

  await step("upload endpoint is rate limited", async () => {
    let last; for (let i = 0; i < 40; i++) last = await postImage(fixture("small.png"), "r.png", "image/png");
    assert.equal(last.status, 429);
  });

  await step("logs contain no API secret and no image bytes; nothing was ever deleted in Cloudinary", async () => {
    const all = logs.join("\n");
    assert.ok(!all.includes(SECRET)); assert.ok(!/\u0089PNG|IHDR|JFIF|RIFF/.test(all));
    assert.deepEqual(cloud.other, []);
  });

  out(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch(e => { out("HARNESS ERROR:", e && e.stack || e); process.exit(2); });
