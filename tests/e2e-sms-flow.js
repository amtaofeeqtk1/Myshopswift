"use strict";

// End-to-end flow check for the SMS / WhatsApp / security changes.
//   Run:  node tests/e2e-sms-flow.js            (production-like: NODE_ENV=production)
//         NODE_ENV=development node tests/e2e-sms-flow.js
//
// It starts the REAL server.js, but with in-memory stand-ins for everything
// external: PostgreSQL (a pattern-matching fake), Stripe, rewards, and
// Twilio (fetch to api.twilio.com is intercepted). No network, no credentials.
//
// What this does NOT prove: that the real SQL is accepted by PostgreSQL, that
// real Twilio/Stripe accept the requests, or that a real phone gets a text.
// See the README "staging checklist" for those.

const assert = require("node:assert/strict");
const crypto = require("crypto");
const Module = require("module");
const path = require("path");
const bcrypt = require("bcryptjs");
const { handleSmsQuery } = require("./helpers/fake-sms-db");

const PORT = 38123;
const BASE = `http://127.0.0.1:${PORT}`;
const PUBLIC_URL = "https://shop.example.com";
const PRODUCTION = (process.env.NODE_ENV || "production") === "production";
// Variants: (default) TWILIO_FROM sender | --messaging-service: TWILIO_MESSAGING_SERVICE_SID (with TWILIO_FROM also set,
// to prove they don't conflict) | --bad-sid: a malformed Messaging Service SID (SMS must switch itself off, orders unaffected).
const VARIANT = process.argv.includes("--messaging-service") ? "service" : process.argv.includes("--bad-sid") ? "badsid" : "from";
const SERVICE_SID = "MG" + "0123456789abcdef0123456789abcdef";
const VARIANT_ENV = VARIANT === "service" ? { TWILIO_MESSAGING_SERVICE_SID: SERVICE_SID }
  : VARIANT === "badsid" ? { TWILIO_MESSAGING_SERVICE_SID: "AC" + "0123456789abcdef0123456789abcdef" } : {};
process.env.NODE_ENV = PRODUCTION ? "production" : "development";

Object.assign(process.env, {
  DATABASE_URL: "postgres://fake/fake", PORT: String(PORT), PUBLIC_URL,
  TWILIO_ACCOUNT_SID: "ACtest", TWILIO_AUTH_TOKEN: "twilio-test-token", TWILIO_FROM: "MyShopSwift", ...VARIANT_ENV,
  STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_WEBHOOK_SECRET: "whsec_test_secret",
  ADMIN_EMAIL: "admin@example.com"
});
for (const k of ["SMTP_HOST", "SMTP_USER", "SMTP_PASS", "OPENAI_API_KEY", "CONTACT_INBOX_EMAIL"]) delete process.env[k];

// ---------------- fakes ----------------
const store = {
  confirmations: new Map(), orders: new Map(), smsRows: [], productVariations: [], customQuantities: [],
  notifications: new Map(), newsletterSubscribers: [], newsletterSuppressions: new Map(),
  newsletterConsentEvents: [], schemaEnsured: false, breakOrderReads: false,
  productAvailable: true, sellOutAtLock: false, failOrderInsert: false, transactionSnapshot: null,
  // JSONB is a read-only fallback. A separate table row is required for purchase.
  variationProduct: {
    id: 2, name: "Sweet Beans", category: "grocery", price: "6.99", old_price: null,
    icon: "", tag: "", image: "", description: "", brands: [], available: true,
    variations: [
      { id: "101", label: "1.5kg", size: "1.5kg", price: 6.99, stock: 5, enabled: true, available: true },
      { id: "legacy-4", label: "4kg", size: "4kg", price: 15.99, stock: 2, enabled: true, available: true }
    ]
  }
};
const USER = { id: "u1", name: "Test Customer", email: "c@example.com", password_hash: bcrypt.hashSync("password123", 4), phone: "", email_verified: true, created_at: new Date() };
const OTHER = { id: "u2", name: "Other Person", email: "o@example.com", password_hash: "x", phone: "", email_verified: true, created_at: new Date() };
const THIRD = { id: "u3", name: "Third Person", email: "t@example.com", password_hash: "x", phone: "", email_verified: true, created_at: new Date() };
const SESSIONS = { usertoken: USER, othertoken: OTHER, thirdtoken: THIRD };

const norm = sql => sql.replace(/\s+/g, " ").trim();

let testDeliveryFee = 5.99;
class FakePool {
  async connect() { return { query: (...a) => this.query(...a), release() {} }; }
  async query(sql, params = []) {
    const q = norm(sql);
    if (q === "BEGIN") { store.transactionSnapshot = { productVariations: structuredClone(store.productVariations), customQuantities: structuredClone(store.customQuantities), orders: structuredClone(store.orders) }; return { rows: [] }; }
    if (q === "COMMIT") { store.transactionSnapshot = null; return { rows: [] }; }
    if (q === "ROLLBACK") { if (store.transactionSnapshot) { store.productVariations=store.transactionSnapshot.productVariations;store.customQuantities=store.transactionSnapshot.customQuantities;store.orders=store.transactionSnapshot.orders;store.transactionSnapshot=null; } return { rows: [] }; }
    if (q.startsWith("SELECT NOW()")) return { rows: [{}] };
    if (q.startsWith("SELECT DISTINCT z.id,z.name,z.fee FROM delivery_zones")) {
      return { rows: params[1] === "E1" ? [{ id: 1, name: "East London", fee: testDeliveryFee }] : [] };
    }
    if (q.startsWith("CREATE TABLE IF NOT EXISTS product_variations")) return { rows: [] };
    if (q.includes("CREATE TABLE IF NOT EXISTS sms_notifications")) { store.schemaEnsured = true; return { rows: [] }; }
    if (/^(CREATE TABLE IF NOT EXISTS newsletter_|CREATE INDEX IF NOT EXISTS newsletter_|ALTER TABLE newsletter_|CREATE UNIQUE INDEX IF NOT EXISTS orders_newsletter)/.test(q)
      || q.startsWith("ALTER TABLE orders ADD COLUMN IF NOT EXISTS newsletter_")) return { rows: [] };
    const sms = handleSmsQuery(store.smsRows, sql, params);
    if (sms !== undefined) return sms;
    if (q.startsWith("WITH next AS") && q.includes("newsletter_campaigns")) return {rows:[]};
    if (q.startsWith("UPDATE newsletter_campaign_recipients SET status='failed',error_code='worker_interrupted'")) return {rows:[]};

    if (q.includes("FROM sessions s JOIN users u")) { const u = SESSIONS[params[0]]; return { rows: u ? [u] : [] }; }
    if (q.startsWith("SELECT token FROM admin_sessions")) return { rows: params[0] === "admintoken" ? [{ token: "admintoken" }] : [] };
    if (q.startsWith("INSERT INTO sessions")) return { rows: [] };
    if (q.includes("FROM users WHERE LOWER(email) = LOWER($1)")) return { rows: String(params[0]).toLowerCase() === USER.email ? [USER] : [] };
    if (q.startsWith("UPDATE password_resets") || q.startsWith("INSERT INTO password_resets")) return { rows: [] };
    if (q.startsWith("DELETE FROM sessions WHERE user_id")) { store.sessionsClearedFor = params[0]; return { rows: [] }; }
    if (q.startsWith("UPDATE users SET phone")) return { rows: [] };
    if (q.startsWith("SELECT * FROM newsletter_subscribers WHERE email=$1 FOR UPDATE")) {
      const s=store.newsletterSubscribers.find(x=>x.email===params[0]);return {rows:s?[{...s}]:[]};
    }
    if (q.startsWith("SELECT reason FROM newsletter_suppressions")) {
      const reason=store.newsletterSuppressions.get(params[0]);return {rows:reason?[{reason}]:[]};
    }
    if (q.startsWith("INSERT INTO newsletter_subscribers")) {
      const [id,email,source,consent_version,coupon]=params,s={id,email,source,status:"active",consent_at:new Date(),consent_version,first_order_coupon_code:coupon,coupon_redeemed_order_id:null};
      store.newsletterSubscribers.push(s);return {rows:[{...s}]};
    }
    if (q.startsWith("INSERT INTO newsletter_consent_events")) {
      store.newsletterConsentEvents.push({subscriber_id:params[0],action:q.match(/VALUES\(\$1,'([^']+)'/)[1],source:params[1]});return {rows:[]};
    }
    if (q.startsWith("SELECT s.id, s.email, s.status, s.consent_at")) {
      const s=store.newsletterSubscribers.find(x=>x.first_order_coupon_code===params[0]&&x.email===String(params[2]).toLowerCase()&&x.status==="active"&&!store.newsletterSuppressions.has(x.email));
      const hasPrior=[...store.orders.values()].some(o=>o.user_id===params[1]&&o.status!=="cancelled");
      return {rows:s?[{id:s.id,email:s.email,status:s.status,consent_at:s.consent_at,coupon_redeemed_order_id:s.coupon_redeemed_order_id,has_prior_order:hasPrior}]:[]};
    }
    if (q.startsWith("SELECT s.id,s.coupon_redeemed_order_id FROM newsletter_subscribers")) {
      const s=store.newsletterSubscribers.find(x=>x.first_order_coupon_code===params[0]&&x.email===String(params[1]).toLowerCase()&&x.status==="active"&&!store.newsletterSuppressions.has(x.email));
      return {rows:s?[{id:s.id,coupon_redeemed_order_id:s.coupon_redeemed_order_id}]:[]};
    }
    if (q.startsWith("SELECT 1 FROM orders WHERE user_id=$1 AND status<>'cancelled'")) {
      return {rows:[...store.orders.values()].some(o=>o.user_id===params[0]&&o.status!=="cancelled")?[{exists:1}]:[]};
    }
    if (q.startsWith("UPDATE newsletter_subscribers SET coupon_redeemed_order_id=$1")) {
      const s=store.newsletterSubscribers.find(x=>x.first_order_coupon_code===params[1]);if(s)s.coupon_redeemed_order_id=params[0];return {rows:[]};
    }
    if (q.startsWith("UPDATE newsletter_subscribers SET coupon_redeemed_order_id=NULL")) {
      const s=store.newsletterSubscribers.find(x=>x.coupon_redeemed_order_id===params[0]);if(s)s.coupon_redeemed_order_id=null;return {rows:[]};
    }
    if (q.startsWith("SELECT * FROM categories")) return { rows: [{ id:"grocery", name:"grocery", icon:"", image:"" }] };

    if(q.startsWith("DELETE FROM products WHERE id != ALL")){return {rows:[]};}
    if(q.startsWith("DELETE FROM categories WHERE id != ALL")){return {rows:[]};}
    if(q.startsWith("INSERT INTO categories"))return {rows:[]};
    if(q.startsWith("INSERT INTO products")){
      const [id,name,category,price,old_price,icon,tag,image,description,brands,available,variations,hasAvailability,hasVariations]=params;
      if(id===2)store.variationProduct={...store.variationProduct,name,category,price:String(price),old_price,icon,tag,image,description,brands:JSON.parse(brands),available,variations:hasVariations?JSON.parse(variations):store.variationProduct.variations};
      return {rows:[]};
    }
    if (q.startsWith("SELECT id FROM product_variations WHERE product_id=$1 ORDER BY id FOR UPDATE")) {
      return { rows: store.productVariations.filter(v => Number(v.product_id) === Number(params[0])).map(v => ({ id: v.id })) };
    }
    if (q.startsWith("DELETE FROM product_variations WHERE product_id=$1 AND id != ALL")) {
      const retained = new Set(params[1].map(Number));
      store.productVariations = store.productVariations.filter(v => Number(v.product_id) !== Number(params[0]) || retained.has(Number(v.id)));
      return { rows: [] };
    }
    if (q.startsWith("DELETE FROM product_variations WHERE product_id=$1")) {
      store.productVariations = store.productVariations.filter(v => Number(v.product_id) !== Number(params[0]));
      return { rows: [] };
    }
    if (q.startsWith("UPDATE product_variations SET size_name=$1")) {
      const [size_name, price, stock_quantity, available, id, product_id] = params;
      const variation = store.productVariations.find(v => Number(v.id) === Number(id) && Number(v.product_id) === Number(product_id));
      if (variation) Object.assign(variation, { size_name, price: String(price), stock_quantity: Number(stock_quantity), available });
      return { rows: [] };
    }
    if (q.startsWith("INSERT INTO product_variations")) {
      const [product_id, size_name, price, stock_quantity, available] = params;
      const id = Math.max(0, ...store.productVariations.map(v => Number(v.id))) + 1;
      store.productVariations.push({ id, product_id, size_name, price: String(price), stock_quantity: Number(stock_quantity), available });
      return { rows: [{ id }] };
    }
    if (q.startsWith("SELECT product_id,enabled,unit,unit_price,stock_quantity,min_quantity,step_quantity FROM product_custom_quantities ORDER BY")) return { rows: store.customQuantities.map(x=>({...x})) };
    if (q.startsWith("SELECT product_id,enabled,unit,unit_price,stock_quantity,min_quantity,step_quantity FROM product_custom_quantities WHERE product_id=$1 FOR UPDATE")) {
      const c=store.customQuantities.find(x=>Number(x.product_id)===Number(params[0]));return {rows:c?[{...c}]:[]};
    }
    if (q.startsWith("INSERT INTO product_custom_quantities")) {
      const [product_id,enabled,unit,unit_price,stock_quantity,min_quantity,step_quantity]=params;
      const c={product_id,enabled,unit,unit_price:String(unit_price),stock_quantity:String(stock_quantity),min_quantity:String(min_quantity),step_quantity:String(step_quantity)};
      const prior=store.customQuantities.findIndex(x=>Number(x.product_id)===Number(product_id));if(prior<0)store.customQuantities.push(c);else store.customQuantities[prior]=c;return {rows:[]};
    }
    if (q.startsWith("UPDATE product_custom_quantities SET stock_quantity=stock_quantity-$1::numeric")) {
      const c=store.customQuantities.find(x=>Number(x.product_id)===Number(params[1]));const next=c?Number(c.stock_quantity)-Number(params[0]):NaN;
      if(c&&c.enabled&&next>=-1e-9){c.stock_quantity=next.toFixed(3);return {rows:[{product_id:c.product_id}],rowCount:1};}return {rows:[],rowCount:0};
    }
    if (q.startsWith("UPDATE product_custom_quantities SET stock_quantity=stock_quantity+$1::numeric")) {
      const c=store.customQuantities.find(x=>Number(x.product_id)===Number(params[1]));if(c)c.stock_quantity=(Number(c.stock_quantity)+Number(params[0])).toFixed(3);return {rows:c?[{product_id:c.product_id}]:[],rowCount:c?1:0};
    }

    if (q.startsWith("SELECT id, name, price, available FROM products WHERE id = ANY")) {
      if(store.sellOutAtLock){store.productAvailable=false;store.sellOutAtLock=false;}
      return {rows:params[0].flatMap(id=>id===1?[{id:1,name:"Rice",price:"10.00",available:store.productAvailable}]:id===2?[{id:2,name:store.variationProduct.name,price:store.variationProduct.price,available:store.variationProduct.available}]:[])};
    }
    if (q.startsWith("SELECT id, name, price, available, variations FROM products WHERE id = ANY")) {
      if(store.sellOutAtLock){store.productAvailable=false;store.sellOutAtLock=false;}
      return {rows:params[0].flatMap(id=>id===1?[{id:1,name:"Rice",price:"10.00",available:store.productAvailable,variations:[]}]:id===2?[{...store.variationProduct,price:store.variationProduct.price,variations:JSON.parse(JSON.stringify(store.variationProduct.variations))}]:[])};
    }
    if(q.startsWith("SELECT id, variations FROM products WHERE id=ANY"))return {rows:params[0].includes(2)?[{id:2,variations:JSON.parse(JSON.stringify(store.variationProduct.variations))}]:[]};
    if(q.startsWith("UPDATE products SET variations=$1::jsonb WHERE id=$2")){if(params[1]===2)store.variationProduct.variations=JSON.parse(params[0]);return {rows:[]};}
    if (q.startsWith("UPDATE products SET available = $1 WHERE id = $2 RETURNING id, available")) {
      if(params[1]!==1)return {rows:[]};store.productAvailable=params[0];return {rows:[{id:1,available:store.productAvailable}]};
    }
    if (q.startsWith("SELECT * FROM products")) {
      return { rows: [{ id: 1, name: "Rice", category: "grocery", price: "10.00", old_price: null, icon: "", tag: "", image: "", description: "", brands: [], available:store.productAvailable,variations:[] },{...store.variationProduct,variations:JSON.parse(JSON.stringify(store.variationProduct.variations))}] };
    }
    if (q.startsWith("SELECT * FROM product_variations")) return { rows: store.productVariations.map(v=>({...v})) };
    if (q.startsWith("SELECT id,size_name,price,stock_quantity,available FROM product_variations WHERE id=$1")) {
      const v=store.productVariations.find(x=>Number(x.id)===Number(params[0])&&Number(x.product_id)===Number(params[1]));return {rows:v?[{...v}]:[]};
    }
    if (q.startsWith("UPDATE product_variations SET stock_quantity=stock_quantity-$1")) {
      const v=store.productVariations.find(x=>Number(x.id)===Number(params[1])&&Number(x.product_id)===Number(params[2]));if(v)v.stock_quantity=Number(v.stock_quantity)-Number(params[0]);return {rows:v?[{id:v.id}]:[],rowCount:v?1:0};
    }
    if (q.startsWith("SELECT status,items FROM orders WHERE id=$1 FOR UPDATE")) {
      const o=store.orders.get(params[0]);return {rows:o?[{status:o.status,items:o.items}]:[]};
    }
    if (q.startsWith("UPDATE product_variations SET stock_quantity=stock_quantity+$1")) {
      const v=store.productVariations.find(x=>Number(x.id)===Number(params[1]));if(v)v.stock_quantity=Number(v.stock_quantity)+Number(params[0]);return {rows:[]};
    }
    if (q.startsWith("SELECT COUNT(*)::int AS n FROM orders")) return { rows: [{ n: 2 }] };

    if (q.startsWith("INSERT INTO orders")) {
      if(store.failOrderInsert){store.failOrderInsert=false;throw new Error("simulated order insert failure");}
      const [id, user_id, customer_name, customer_email, phone, items, subtotal, delivery_fee, delivery_free_reason, total,
        points_used, points_value, amount_due, points_deducted, payment_method, address, order_note, status, created_at, newsletter_discount, newsletter_coupon_code] = params;
      store.orders.set(id, {
        id, user_id, customer_name, customer_email, phone, items: JSON.parse(items), subtotal, delivery_fee, delivery_free_reason, total,
        points_used, points_value, amount_due, points_deducted, payment_method, address: JSON.parse(address), order_note, status, created_at,
        newsletter_discount, newsletter_coupon_code,
        placed_email_sent: false, payment_email_sent: false
      });
      return { rows: [] };
    }
    let m = q.match(/^UPDATE orders SET (\w+_email_sent) = true WHERE id = \$1 AND \1 = false RETURNING id/);
    if (m) { const o = store.orders.get(params[0]); if (!o || o[m[1]]) return { rows: [] }; o[m[1]] = true; return { rows: [{ id: o.id }] }; }
    if (q.startsWith("SELECT * FROM orders WHERE id = $1")) {
      if (store.breakOrderReads) throw new Error("simulated database outage");
      if (store.staleRead && store.staleRead.id === params[0]) { const st = store.staleRead; store.staleRead = null; return { rows: [{ ...st }] }; } // a caller that read the order before another finished
      const o = store.orders.get(params[0]); return { rows: o ? [{ ...o }] : [] };
    }
    if (q.startsWith("SELECT id, user_id, status, items FROM orders WHERE id=$1 AND user_id=$2")) {const o=store.orders.get(params[0]);return {rows:o&&o.user_id===params[1]?[{id:o.id,user_id:o.user_id,status:o.status,items:o.items}]:[]};}
    if (q === "SELECT id, user_id, status, items FROM orders WHERE id=$1 FOR UPDATE") {const o=store.orders.get(params[0]);return {rows:o?[{id:o.id,user_id:o.user_id,status:o.status,items:o.items}]:[]};}
    if (q.startsWith("SELECT * FROM orders WHERE user_id = $1")) return { rows: [...store.orders.values()].filter(o => o.user_id === params[0]) };
    if (q.startsWith("UPDATE orders SET status = CASE WHEN status = 'awaiting_payment' THEN $1 ELSE status END, points_deducted = (points_deducted OR $2) WHERE id = $3")) {
      // same semantics as PostgreSQL: status moves only out of awaiting_payment; the flag can only be switched on
      const o = store.orders.get(params[2]);
      if (o.status === "awaiting_payment") o.status = params[0];
      o.points_deducted = !!(o.points_deducted || params[1]); return { rows: [] };
    }
    if (q.startsWith("UPDATE orders SET status='cancelled' WHERE id=$1")) { const o=store.orders.get(params[0]);if(o)o.status="cancelled";return {rows:[]}; }
    if (q.startsWith("UPDATE orders SET status = $1 WHERE id = $2")) { store.orders.get(params[1]).status = params[0]; return { rows: [] }; }
    if (q.startsWith("UPDATE orders SET status='cancelled' WHERE id=$1")) { store.orders.get(params[0]).status = "cancelled"; return { rows: [] }; }

    if (q.startsWith("SELECT * FROM notifications WHERE dedupe_key")) { const n = store.notifications.get(params[0]); return { rows: n ? [n] : [] }; }
    if (q.startsWith("INSERT INTO notifications")) {
      const [id, type, title, message, order_id, customer_id, dedupe_key, created_at] = params;
      const n = { id, type, title, message, order_id, customer_id, dedupe_key, read: false, created_at };
      store.notifications.set(dedupe_key, n); return { rows: [n] };
    }
    if (q.includes("COUNT(*)::int AS count FROM notifications")) return { rows: [{ count: store.notifications.size }] };

    if (q.startsWith("CREATE TABLE IF NOT EXISTS order_payment_confirmations")) return { rows: [] };
    if (q.startsWith("INSERT INTO order_payment_confirmations")) {
      const [order_id, source, stripe_session_id] = params;
      if (!store.confirmations.has(order_id)) store.confirmations.set(order_id, { order_id, source, stripe_session_id });   // ON CONFLICT DO NOTHING
      return { rows: [] };
    }
    if (q.startsWith("SELECT order_id, source, stripe_session_id FROM order_payment_confirmations WHERE order_id = $1")) {
      const r = store.confirmations.get(params[0]); return { rows: r ? [{ ...r }] : [] };
    }

    throw new Error("e2e fake db: unmocked SQL: " + q.slice(0, 110));
  }
}

const rewardsCalls = [];
let testPointsBalance = 0;
let testPointDebitFailure = false;
const seenRewardRefs = new Set();
const fakeRewards = {
  readSettings: async () => ({ voucherPointsPerPound: 10 }),
  getOrCreateAccount: async () => ({ pointsBalance: testPointsBalance }),
  awardPoints: async tx => {
    if (tx.points < 0 && testPointDebitFailure) return { error: "insufficient_points" };
    // like the real rewards.awardPoints: a refId that was already processed does nothing and returns null
    if (tx.refId) { const key = tx.type + ":" + tx.refId; if (seenRewardRefs.has(key)) return null; seenRewardRefs.add(key); }
    testPointsBalance += tx.points;
    return { error: null };
  },
  awardSignupBonus: async () => null,
  ensureSchema: async () => ({ ok: true }),
  processQualifyingPurchase: async o => { rewardsCalls.push(["award", o.id]); },
  reverseQualifyingPurchase: async o => { rewardsCalls.push(["reverse", o.id]); }
};

const realStripe = require("stripe")("sk_test_fake");
const stripeSessions = new Map(); // sessionId -> orderId
const stripeSessionOptions = new Map();
let stripeCreateFails = false;
const paidOrders = new Set();      // orders Stripe reports as paid (used by the admin delivery check, which asks Stripe directly)
const refundedOrders = new Set();  // orders whose payment was fully refunded in Stripe
const stripeStats = { list: 0, retrieve: 0, intents: 0 };
let stripeOutage = false;
function fakeStripeFactory() {
  return {
    webhooks: realStripe.webhooks,
    checkout: { sessions: {
      create: async opts => { if(stripeCreateFails)throw new Error("simulated Stripe session failure");const id = "cs_" + crypto.randomBytes(4).toString("hex"); stripeSessions.set(id, opts.metadata.orderId); stripeSessionOptions.set(id,opts); return { id, url: "https://checkout.stripe.test/" + id }; },
      retrieve: async id => { stripeStats.retrieve++; if (stripeOutage) throw new Error("stripe unreachable"); return { id, payment_status: "paid", payment_intent: "pi_" + stripeSessions.get(id), metadata: { orderId: stripeSessions.get(id) } }; },
      list: async () => {
        stripeStats.list++; if (stripeOutage) throw new Error("stripe unreachable");
        return { has_more: false, data: [...stripeSessions.entries()].map(([id, orderId]) => ({ id, payment_status: paidOrders.has(orderId) ? "paid" : "unpaid", payment_intent: "pi_" + orderId, metadata: { orderId } })) };
      }
    } },
    paymentIntents: { retrieve: async id => {
      stripeStats.intents++; if (stripeOutage) throw new Error("stripe unreachable");
      const refunded = refundedOrders.has(id.slice(3));
      return { id, latest_charge: { amount: 1000, amount_refunded: refunded ? 1000 : 0, refunded } };
    } }
  };
}

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "dotenv") return { config() { return {}; } }; // never load the real .env (real SMTP/DB/Stripe secrets)
  if (request === "pg") return { Pool: FakePool };
  if (request === "stripe") return fakeStripeFactory;
  if (request === "./rewards" && parent && path.basename(parent.filename) === "server.js") return () => fakeRewards;
  return origLoad.apply(this, arguments);
};

const realFetch = globalThis.fetch;
const twilio = { calls: [], mode: "ok", n: 0 };
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith("https://api.twilio.com/")) {
    twilio.calls.push({ url: String(url), params: new URLSearchParams(init.body), auth: init.headers.Authorization });
    if (twilio.mode === "fail") return { ok: false, status: 400, json: async () => ({ code: 21211, message: "The 'To' number +447739320205 is not valid" }) };
    return { ok: true, status: 201, json: async () => ({ sid: "SM" + (++twilio.n).toString().padStart(4, "0"), status: "queued" }) };
  }
  return realFetch(url, init);
};

const serverLogs = [];
for (const k of ["log", "warn", "error"]) { console[k] = (...a) => { serverLogs.push(a.join(" ")); }; }
const out = (...a) => process.stdout.write(a.join(" ") + "\n");

// ---------------- helpers ----------------
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function http(method, url, { body, cookie, headers = {}, raw } = {}) {
  const h = { ...headers };
  if (cookie) h.Cookie = cookie;
  let payload;
  if (raw !== undefined) payload = raw;
  else if (body !== undefined) { h["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
  const res = await realFetch(BASE + url, { method, headers: h, body: payload, redirect: "manual" });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch (e) { /* not json */ }
  return { status: res.status, json, text, headers: res.headers };
}
const user = { cookie: "session=usertoken" };
const other = { cookie: "session=othertoken" };
const admin = { cookie: "admin_session=admintoken" };
const GOOD_ADDRESS = { line1: "1 High Street", city: "London", postcode: "E1 6AN" };
const placeOrder = (over = {}, who = user) => http("POST", "/api/orders", { ...who, body: { items: [{ productId: 1, qty: 1 }], paymentMethod: "card", address: GOOD_ADDRESS, phone: "07739 320205", ...over } });
const twilioBodiesFor = orderId => twilio.calls.filter(c => c.params.get("Body").includes(orderId.slice(0, 8))).map(c => c.params.get("Body"));
const smsFor = (orderId, event) => store.smsRows.filter(r => r.order_id === orderId && (!event || r.event === event));
const twilioSig = (url, params) => crypto.createHmac("sha1", process.env.TWILIO_AUTH_TOKEN).update(url + Object.keys(params).sort().map(k => k + params[k]).join("")).digest("base64");

let passed = 0, failed = 0;
async function step(name, fn) {
  if (process.argv.includes("--delivery-only") && !name.startsWith("delivery zones")) return;
  try { await fn(); passed++; out("  ok  -", name); }
  catch (e) { failed++; out("  FAIL-", name, "\n       ", (e && e.message || e).toString().split("\n").slice(0, 6).join("\n        ")); }
}

// ---------------- run ----------------
(async () => {
  out(`\nE2E flow check (NODE_ENV=${process.env.NODE_ENV})\n`);
  require("../server.js");
  for (let i = 0; i < 50; i++) { try { if ((await realFetch(BASE + "/api/health")).ok) break; } catch (e) { /* not up yet */ } await sleep(100); }
  await sleep(100);

  await step("server boots, health OK, sms_notifications table ensured at startup", async () => {
    assert.equal((await http("GET", "/api/health")).status, 200);
    assert.equal(store.schemaEnsured, true);
  });

  await step("admin catalogue saves and serves table-backed variation labels, prices, stock, and availability",async()=>{
    store.productVariations = [
      { id: 201, product_id: 2, size_name: "1.5kg", price: "6.99", stock_quantity: 5, available: true },
      { id: 202, product_id: 2, size_name: "4kg", price: "15.99", stock_quantity: 2, available: true },
      { id: 203, product_id: 2, size_name: "Legacy pack", price: "10.00", stock_quantity: 10, available: false }
    ];
    const before=await http("GET","/api/products");assert.equal(before.status,200);
    assert.deepEqual(before.json.products.find(p=>p.id===2).variations.map(v=>[v.id,v.label,v.price,v.stock,v.source,v.available]),[[201,"1.5kg",6.99,5,"table",true],[202,"4kg",15.99,2,"table",true],[203,"Legacy pack",10,10,"table",false]]);
    const payload={categories:[{id:"grocery",name:"grocery",icon:"",image:""}],products:before.json.products.map(p=>p.id===2?{...p,variationsEdited:true,variations:p.variations.map(v=>({...v,stock:v.stock}))}:p)};
    const saved=await http("PUT","/api/products",{...admin,body:payload});assert.equal(saved.status,200,saved.text);
    assert.equal((await http("GET","/api/products")).json.products.find(p=>p.id===2).variations.length,3);
    assert.deepEqual(store.productVariations.map(v=>[v.id,v.stock_quantity]),[[201,5],[202,2],[203,10]],"admin variation edits persist to the authoritative table");
  });

  await step("variation checkout ignores client prices, snapshots selected option, charges Stripe the server total, and restores stock on cancellation",async()=>{
    const smsCallsBefore=twilio.calls.length;
    const initial=store.productVariations.map(v=>v.stock_quantity);
    const missing=await placeOrder({items:[{productId:2,qty:1}]});assert.equal(missing.status,400);assert.match(missing.json.error,/Choose a size/);
    const invalid=await placeOrder({items:[{productId:2,variationId:999,qty:1}]});assert.equal(invalid.status,400);
    const tableRows=store.productVariations;store.productVariations=[];
    const fallback=(await http("GET","/api/products")).json.products.find(p=>p.id===2).variations;
    assert.deepEqual(fallback.map(v=>[v.id,v.source,v.label,v.price]),[["101","jsonb","1.5kg",6.99],["legacy-4","jsonb","4kg",15.99]],"JSONB variations remain readable when no table rows exist");
    const jsonbOnly=await placeOrder({items:[{productId:2,variationId:101,qty:1}]});assert.equal(jsonbOnly.status,409,"JSONB-only variation is displayable but not purchasable");
    store.productVariations=tableRows;
    const over=await placeOrder({items:[{productId:2,variationId:202,qty:3}]});assert.equal(over.status,409);
    const response=await placeOrder({items:[{productId:2,variationId:201,qty:1,price:0.01,sku:"FORGED"},{productId:2,variationId:202,qty:1,price:0.01,variationLabel:"Forged"}]});
    assert.equal(response.status,201,response.text);
    await sleep(100);
    assert.equal(twilio.calls.length,smsCallsBefore+(VARIANT==="badsid"?0:1),"variation orders use the existing notification configuration");
    const order=response.json.order;assert.equal(order.subtotal,22.98);assert.deepEqual(order.items.map(i=>[i.variationId,i.variationLabel,i.sku,i.price]),[[201,"1.5kg","",6.99],[202,"4kg","",15.99]]);
    const sessionId=[...stripeSessions.entries()].find(([,id])=>id===order.id)[0],stripe=stripeSessionOptions.get(sessionId);
    assert.deepEqual(stripe.line_items.slice(0,2).map(item=>[item.price_data.unit_amount,item.quantity,item.price_data.product_data.name]),[[699,1,"Sweet Beans — 1.5kg"],[1599,1,"Sweet Beans — 4kg"]]);
    const chargeCents=stripe.line_items.reduce((n,item)=>n+item.price_data.unit_amount*item.quantity,0);assert.equal(chargeCents,Math.round(order.amountDue*100));
    assert.deepEqual(store.productVariations.map(v=>v.stock_quantity),[initial[0]-1,initial[1]-1,initial[2]]);
    const cancelled=await http("PUT",`/api/orders/${order.id}/status`,{...admin,body:{status:"cancelled"}});assert.equal(cancelled.status,200,cancelled.text);
    assert.deepEqual(store.productVariations.map(v=>v.stock_quantity),initial);
  });

  if (VARIANT === "badsid") {
    await step("malformed Messaging Service SID: SMS switches itself off with a clear reason; orders still succeed; nothing sent to Twilio", async () => {
      assert.ok(serverLogs.some(l => l.includes("SMS is OFF because of a configuration problem")));
      assert.ok(serverLogs.some(l => l.includes("TWILIO_MESSAGING_SERVICE_SID is not a valid Messaging Service SID") && l.includes("Account SID")));
      assert.ok(!serverLogs.join("\n").includes("0123456789abcdef0123456789abcdef"), "the SID value is never logged");
      const r = await placeOrder();
      assert.equal(r.status, 201, "checkout is unaffected");
      await sleep(100);
      assert.equal(twilio.calls.length, 0);
      assert.equal(store.smsRows.length, 0, "no failed rows are created for every order");
      const adminInfo = await http("GET", "/api/admin/sms-notifications", admin);
      assert.equal(adminInfo.json.configured, false);
      assert.match(adminInfo.json.problems[0], /not a valid Messaging Service SID/);
    });
    out(`\n${passed} passed, ${failed} failed\n`);
    process.exit(failed ? 1 : 0);
  }

  await step("admin SMS endpoints and delivery callback reject anonymous callers", async () => {
    assert.equal((await http("GET", "/api/admin/sms-notifications")).status, 401);
    assert.equal((await http("POST", "/api/admin/sms-notifications/x/retry")).status, 401);
    assert.equal((await http("GET", "/api/admin/sms-notifications", other)).status, 401, "a logged-in customer is not an admin");
    const form = "MessageSid=SM0001&MessageStatus=delivered";
    const noSig = await http("POST", "/api/sms/twilio-status", { raw: form, headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    const badSig = await http("POST", "/api/sms/twilio-status", { raw: form, headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Twilio-Signature": "AAAA" } });
    assert.equal(noSig.status, 403);
    assert.equal(badSig.status, 403);
  });

  let order1;
  await step("card order: created as awaiting payment and 'order received' SMS goes to the checkout number", async () => {
    const smsCallsBefore=twilio.calls.length;
    const r = await placeOrder();
    assert.equal(r.status, 201);
    order1 = r.json.order;
    await sleep(100);
    assert.equal(twilio.calls.length, smsCallsBefore + 1);
    const c = twilio.calls[twilio.calls.length - 1];
    assert.equal(c.params.get("To"), "+447739320205");
    if (VARIANT === "service") {
      assert.equal(c.params.get("MessagingServiceSid"), SERVICE_SID);
      assert.equal(c.params.has("From"), false, "From must not accompany MessagingServiceSid");
    } else {
      assert.equal(c.params.get("From"), "MyShopSwift");
      assert.equal(c.params.has("MessagingServiceSid"), false);
    }
    assert.equal(c.params.get("Body"), `MyShopSwift: Your order ${order1.id.slice(0, 8)} has been successfully received. Thank you for shopping with us!`);
    assert.equal(c.params.get("StatusCallback"), PUBLIC_URL + "/api/sms/twilio-status");
    assert.ok(c.auth.startsWith("Basic "));
    assert.equal(smsFor(order1.id, "order_placed")[0].status, "queued");
    assert.equal(store.orders.get(order1.id).id, order1.id, "reference matches the stored record");
  });

  await step("legacy cash-on-delivery API request is rejected without creating an order", async () => {
    const before = store.orders.size;
    const r = await placeOrder({ paymentMethod: "cod" });
    assert.equal(r.status, 400);
    assert.equal(store.orders.size, before);
  });

  await step("checkout lists card before points and has no legacy payment choice", async () => {
    const html = require("fs").readFileSync(require("path").join(__dirname, "../public/index.html"), "utf8");
    const options = [...html.matchAll(/name="payMethod" value="([^"]+)"/g)].map(match => match[1]);
    assert.deepEqual(options, ["card", "points"]);
  });

  await step("points-only order is confirmed only after points are deducted", async () => {
    testPointsBalance = 1000;
    const r = await placeOrder({ paymentMethod: "points", pointsToUse: 1000 });
    assert.equal(r.status, 201);
    assert.equal(r.json.order.paymentMethod, "points");
    assert.equal(r.json.order.status, "pending");
    assert.equal(r.json.order.amountDue, 0);
    assert.equal(r.json.order.pointsDeducted, true);
  });

  await step("points debit failure does not create a confirmed order", async () => {
    testPointsBalance = 1000;
    testPointDebitFailure = true;
    const before = store.orders.size;
    const r = await placeOrder({ paymentMethod: "points", pointsToUse: 1000 });
    assert.equal(r.status, 409);
    assert.equal(store.orders.size, before);
    testPointDebitFailure = false;
  });

  await step("invalid UK phone number is rejected before order creation", async () => {
    const before = twilio.calls.length;
    const ordersBefore = store.orders.size;
    const r = await placeOrder({ phone: "0207 946 0958" });
    assert.equal(r.status, 400);
    assert.equal(store.orders.size, ordersBefore);
    await sleep(80);
    assert.equal(twilio.calls.length, before);
  });

  let failedOrder, failedRow;
  await step("provider outage: order still created (201); failure recorded; admin sees it", async () => {
    twilio.mode = "fail";
    const r = await placeOrder();
    assert.equal(r.status, 201, "SMS failure must never fail the order");
    failedOrder = r.json.order;
    await sleep(80);
    failedRow = smsFor(failedOrder.id, "order_placed")[0];
    assert.equal(failedRow.status, "failed");
    assert.ok(!/7739|320205/.test(failedRow.error_message), "no phone number stored in the error");
    twilio.mode = "ok";
    const list = await http("GET", "/api/admin/sms-notifications", admin);
    assert.equal(list.status, 200);
    assert.equal(list.json.configured, true);
    const entry = list.json.notifications.find(n => n.id === failedRow.id);
    assert.equal(entry.status, "failed");
    assert.equal(entry.retryable, true);
    assert.ok(!/7739|320205|api\.twilio|twilio-test-token/.test(list.text), "admin API leaks no phone number or secret");
  });

  await step("admin retry: sends once; a second retry cannot send a duplicate", async () => {
    const before = twilio.calls.length;
    const r1 = await http("POST", `/api/admin/sms-notifications/${failedRow.id}/retry`, admin);
    assert.equal(r1.status, 200);
    assert.equal(r1.json.notification.status, "queued");
    assert.equal(r1.json.notification.attempts, 2);
    const r2 = await http("POST", `/api/admin/sms-notifications/${failedRow.id}/retry`, admin);
    assert.equal(r2.status, 409);
    assert.equal(twilio.calls.length, before + 1);
  });

  await step("admin status changes send SMS only for genuine changes to processing/shipped/delivered/cancelled", async () => {
    const setStatus = s => http("PUT", `/api/orders/${order1.id}/status`, { ...admin, body: { status: s } });
    // This test is about SMS wording, not payment: the card order is treated as already paid and confirmed
    // (Stripe reports it paid, the order is past "awaiting_payment"), so the new delivery check passes.
    paidOrders.add(order1.id); store.orders.get(order1.id).status = "pending";
    const base = twilio.calls.length;
    assert.equal((await setStatus("bogus")).status, 400);
    assert.equal((await setStatus("processing")).status, 200); await sleep(80);
    assert.equal(twilio.calls.length, base + 1);
    assert.match(twilio.calls.at(-1).params.get("Body"), /is now being processed/);
    assert.equal((await setStatus("processing")).status, 200); await sleep(80);   // same status again
    assert.equal(twilio.calls.length, base + 1, "re-saving the same status sends nothing");
    assert.equal((await setStatus("shipped")).status, 200); await sleep(80);
    assert.match(twilio.calls.at(-1).params.get("Body"), /is on the way/);
    assert.equal((await setStatus("pending")).status, 200); await sleep(80);
    assert.equal(twilio.calls.length, base + 2, "'pending' has no SMS");
    assert.equal((await setStatus("shipped")).status, 200); await sleep(80);
    assert.equal(twilio.calls.length, base + 2, "same event is never re-sent for the same order");
    assert.equal((await setStatus("delivered")).status, 200); await sleep(80);
    assert.match(twilio.calls.at(-1).params.get("Body"), /successfully delivered/);
    assert.deepEqual(rewardsCalls.at(-1), ["award", order1.id], "existing rewards-on-delivery behaviour untouched");
    assert.equal(twilio.calls.length, base + 3);
    assert.equal(twilioBodiesFor(order1.id).length, 4, "received, processing, dispatched, delivered");
  });

  await step("cancelled order: customer is told", async () => {
    const base = twilio.calls.length;
    assert.equal((await http("PUT", `/api/orders/${failedOrder.id}/status`, { ...admin, body: { status: "cancelled" } })).status, 200);
    await sleep(80);
    assert.equal(twilio.calls.length, base + 1);
    assert.match(twilio.calls.at(-1).params.get("Body"), /has been cancelled\. Please contact our support team/);
  });

  await step("delivery reports: valid signature updates status; bad signature rejected; late 'sent' cannot overwrite 'delivered'", async () => {
    const row = smsFor(order1.id, "order_placed")[0];
    const url = PUBLIC_URL + "/api/sms/twilio-status";
    const post = (params, sig) => http("POST", "/api/sms/twilio-status", { raw: new URLSearchParams(params).toString(), headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Twilio-Signature": sig } });
    const delivered = { MessageSid: row.provider_message_id, MessageStatus: "delivered", To: "+447739320205" };
    assert.equal((await post(delivered, "forged")).status, 403);
    assert.equal(row.status, "queued");
    assert.equal((await post(delivered, twilioSig(url, delivered))).status, 204);
    assert.equal(row.status, "delivered");
    const late = { ...delivered, MessageStatus: "sent" };
    assert.equal((await post(late, twilioSig(url, late))).status, 204);
    assert.equal(row.status, "delivered");
  });

  let cardOrder;
  await step("card order: 'received' SMS now; payment SMS only after Stripe-verified payment; webhook + return-page overlap sends it once", async () => {
    const base = twilio.calls.length;
    const r = await placeOrder({ paymentMethod: "card" });
    assert.equal(r.status, 201);
    assert.ok(r.json.checkoutUrl);
    cardOrder = r.json.order;
    await sleep(80);
    assert.equal(store.orders.get(cardOrder.id).status, "awaiting_payment");
    assert.equal(twilio.calls.length, base + 1);
    assert.match(twilio.calls.at(-1).params.get("Body"), /successfully received/);
    assert.equal(smsFor(cardOrder.id, "payment_confirmed").length, 0, "no payment SMS from a mere redirect");

    const sessionId = [...stripeSessions.entries()].find(([, oid]) => oid === cardOrder.id)[0];
    const confirm = (who) => http("POST", `/api/orders/${cardOrder.id}/confirm-card-payment`, { ...who, body: { sessionId } });
    assert.equal((await confirm(other)).status, 403, "another customer cannot confirm/see this order");
    assert.equal((await confirm(user)).status, 200); await sleep(80);
    assert.equal(store.orders.get(cardOrder.id).status, "pending");
    assert.equal(smsFor(cardOrder.id, "payment_confirmed").length, 1);

    // Stripe's webhook for the same payment arrives afterwards (and is retried)
    const payload = JSON.stringify({ id: "evt_1", object: "event", type: "checkout.session.completed", data: { object: { id: sessionId, object: "checkout.session", payment_status: "paid", metadata: { orderId: cardOrder.id } } } });
    const header = realStripe.webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET });
    const hook = h => http("POST", "/api/stripe-webhook", { raw: payload, headers: { "Content-Type": "application/json", "Stripe-Signature": h } });
    assert.equal((await hook(header)).status, 200);
    assert.equal((await hook(header)).status, 200); await sleep(80);
    assert.equal(smsFor(cardOrder.id, "payment_confirmed").length, 1);
    assert.equal(twilioBodiesFor(cardOrder.id).filter(b => /Payment for order/.test(b)).length, 1, "customer got exactly one payment text");
    assert.equal((await confirm(user)).status, 200); await sleep(80);
    assert.equal(twilioBodiesFor(cardOrder.id).filter(b => /Payment for order/.test(b)).length, 1, "refreshing the success page resends nothing");
  });

  await step("webhook and return page racing on a points+card order: the late caller can't un-mark the points or roll back an admin's status change", async () => {
    testPointsBalance = 1000;
    const r = await placeOrder({ paymentMethod: "card", pointsToUse: 50 });
    assert.equal(r.status, 201); await sleep(80);
    const id = r.json.order.id;
    assert.equal(r.json.order.pointsUsed, 50);
    const sessionId = [...stripeSessions.entries()].find(([, oid]) => oid === id)[0];
    const stale = { ...store.orders.get(id) };                  // what the second caller read before the first one finished
    assert.equal(stale.status, "awaiting_payment"); assert.equal(stale.points_deducted, false);
    // first caller: the customer's return page
    assert.equal((await http("POST", `/api/orders/${id}/confirm-card-payment`, { ...user, body: { sessionId } })).status, 200);
    assert.equal(store.orders.get(id).points_deducted, true);
    assert.equal(testPointsBalance, 950, "points deducted once");
    store.orders.get(id).status = "processing";                 // an admin moves the order on
    // second caller: Stripe's webhook, working from the stale copy
    store.staleRead = stale;
    const payload = JSON.stringify({ id: "evt_race", object: "event", type: "checkout.session.completed", data: { object: { id: sessionId, object: "checkout.session", payment_status: "paid", metadata: { orderId: id } } } });
    const header = realStripe.webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET });
    assert.equal((await http("POST", "/api/stripe-webhook", { raw: payload, headers: { "Content-Type": "application/json", "Stripe-Signature": header } })).status, 200);
    await sleep(80);
    assert.equal(store.staleRead, null, "the webhook really worked from the stale copy");
    assert.equal(store.orders.get(id).points_deducted, true, "late caller did not write false over true");
    assert.equal(store.orders.get(id).status, "processing", "late caller did not roll the status back to pending");
    assert.equal(testPointsBalance, 950, "points were not deducted a second time");
  });

  // ---------------------------------------------------------------- payment verification before delivery
  const adminSet = (id, status, extra = {}) => http("PUT", `/api/orders/${id}/status`, { ...admin, body: { status, ...extra } });
  const awardCalls = id => rewardsCalls.filter(c => c[0] === "award" && c[1] === id).length;
  const reverseCalls = id => rewardsCalls.filter(c => c[0] === "reverse" && c[1] === id).length;

  await step("6. unpaid card order: delivering or moving it on is refused with a clear message, whatever the request claims; cancelling still works", async () => {
    const r = await placeOrder({ paymentMethod: "card" }); assert.equal(r.status, 201);
    const id = r.json.order.id; assert.equal(store.orders.get(id).status, "awaiting_payment");
    const callsBefore = rewardsCalls.length, smsBefore = twilio.calls.length;
    // the request itself claims the order is paid: it must be ignored
    const d = await adminSet(id, "delivered", { paymentStatus: "paid", paid: true, isPaid: true, payment_status: "paid" });
    assert.equal(d.status, 409);
    assert.equal(d.json.code, "awaiting_payment");
    assert.match(d.json.error, /still awaiting payment.*can't be marked as delivered.*cancel it instead/);
    for (const st of ["processing", "shipped", "pending"]) assert.equal((await adminSet(id, st)).status, 409, "cannot be moved on unpaid: " + st);
    assert.equal(store.orders.get(id).status, "awaiting_payment", "status unchanged");
    assert.equal(rewardsCalls.length, callsBefore, "no reward processing for an unpaid order");
    assert.equal(store.confirmations.has(id), false);
    await sleep(60); assert.equal(twilio.calls.length, smsBefore, "no 'delivered' text sent to the customer");
    assert.equal((await adminSet(id, "cancelled")).status, 200, "cancelling an unpaid order is still allowed");
    const back = await adminSet(id, "delivered");   // cancelled -> delivered must not be a way round the check
    assert.equal(back.status, 409); assert.equal(back.json.code, "no_payment_found");
    assert.equal(store.orders.get(id).status, "cancelled");
    assert.equal((await http("PUT", `/api/orders/${id}/status`, { ...user, body: { status: "delivered" } })).status, 401, "customers cannot call it at all");
  });

  let missedId;
  await step("Stripe has the payment but the webhook never arrived: delivering finishes the order properly (points deducted once, confirmation recorded, rewards once)", async () => {
    testPointsBalance = 1000;
    const r = await placeOrder({ paymentMethod: "card", pointsToUse: 50 }); assert.equal(r.status, 201);
    missedId = r.json.order.id; paidOrders.add(missedId);
    assert.equal(store.orders.get(missedId).status, "awaiting_payment"); assert.equal(store.orders.get(missedId).points_deducted, false);
    assert.equal((await adminSet(missedId, "delivered")).status, 200); await sleep(80);
    const o = store.orders.get(missedId);
    assert.equal(o.status, "delivered"); assert.equal(o.points_deducted, true);
    assert.equal(testPointsBalance, 950, "points deducted exactly once");
    assert.equal(store.confirmations.get(missedId).source, "admin_stripe_check");
    assert.equal(awardCalls(missedId), 1);
    const listsBefore = stripeStats.list, callsBefore = rewardsCalls.length;
    assert.equal((await adminSet(missedId, "delivered")).status, 200, "saving the same status again is a harmless no-op");
    assert.equal(stripeStats.list, listsBefore, "…and does not re-check Stripe"); assert.equal(rewardsCalls.length, callsBefore);
  });

  await step("8. refunds and reversals: leaving 'delivered' still reverses rewards; a fully refunded payment cannot be delivered again; a normal re-delivery works", async () => {
    assert.equal((await adminSet(missedId, "shipped")).status, 200);       // leaving delivered is never blocked
    assert.equal(reverseCalls(missedId), 1);
    refundedOrders.add(missedId);                                           // refunded in the Stripe dashboard
    const d = await adminSet(missedId, "delivered");
    assert.equal(d.status, 409); assert.equal(d.json.code, "refunded"); assert.match(d.json.error, /refunded in Stripe/);
    assert.equal(store.orders.get(missedId).status, "shipped"); assert.equal(awardCalls(missedId), 1, "no rewards for a refunded order");
    assert.equal((await adminSet(missedId, "cancelled")).status, 200, "cancelling a refunded order is allowed");
    refundedOrders.delete(missedId);                                        // refund withdrawn / never happened
    assert.equal((await adminSet(missedId, "delivered")).status, 200);
    assert.equal(awardCalls(missedId), 2, "delivered again: rewards asked to process again (restores once, see rewards-guard tests)");
    assert.equal(testPointsBalance, 950, "points paid for the order untouched throughout");
  });

  await step("Stripe unreachable: delivery is refused with a retry-later message and nothing changes", async () => {
    const r = await placeOrder({ paymentMethod: "card" }); const id = r.json.order.id; paidOrders.add(id);
    stripeOutage = true;
    const d = await adminSet(id, "delivered");
    stripeOutage = false;
    assert.equal(d.status, 503); assert.equal(d.json.code, "unavailable"); assert.match(d.json.error, /try again shortly/);
    assert.equal(store.orders.get(id).status, "awaiting_payment");
    assert.equal((await adminSet(id, "delivered")).status, 200, "works once Stripe is reachable");
  });

  await step("orders paid with points need no card payment and are delivered without asking Stripe", async () => {
    testPointsBalance = 1000;
    const r = await placeOrder({ paymentMethod: "points", pointsToUse: 1000 }); assert.equal(r.status, 201);
    const id = r.json.order.id; const before = { ...stripeStats };
    assert.equal((await adminSet(id, "delivered")).status, 200);
    assert.deepEqual(stripeStats, before, "Stripe not contacted");
    assert.equal(awardCalls(id), 1);
  });

  await step("card payment confirmed by the customer's return page is recorded, and later delivery is checked against that very session", async () => {
    const r = await placeOrder({ paymentMethod: "card" }); const id = r.json.order.id;
    const sessionId = [...stripeSessions.entries()].find(([, oid]) => oid === id)[0];
    assert.equal((await http("POST", `/api/orders/${id}/confirm-card-payment`, { ...user, body: { sessionId } })).status, 200);
    assert.equal(store.confirmations.get(id).source, "return_page"); assert.equal(store.confirmations.get(id).stripe_session_id, sessionId);
    const lists = stripeStats.list;
    assert.equal((await adminSet(id, "delivered")).status, 200);
    assert.equal(stripeStats.list, lists, "found through the recorded session, no search needed");
    assert.equal(awardCalls(id), 1);
  });

  await step("Stripe webhook: forged signature rejected (400); database outage answers 5xx so Stripe retries", async () => {
    const order = store.orders.get(cardOrder.id);
    order.status = "awaiting_payment";
    const payload = JSON.stringify({ id: "evt_2", object: "event", type: "checkout.session.completed", data: { object: { id: "cs_x", object: "checkout.session", payment_status: "paid", metadata: { orderId: cardOrder.id } } } });
    const good = realStripe.webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET });
    const send = h => http("POST", "/api/stripe-webhook", { raw: payload, headers: { "Content-Type": "application/json", "Stripe-Signature": h } });
    assert.equal((await send("t=1,v1=deadbeef")).status, 400);
    store.breakOrderReads = true;
    assert.equal((await send(good)).status, 500);
    store.breakOrderReads = false;
    assert.equal(order.status, "awaiting_payment", "nothing half-applied");
    order.status = "pending";
  });

  await step("paid-but-cancelled order: customer is not told 'payment confirmed', nothing is sent, admin is warned in logs", async () => {
    const r = await placeOrder({ paymentMethod: "card" });
    const id = r.json.order.id;
    await sleep(80);
    store.orders.get(id).status = "cancelled";
    const sessionId = [...stripeSessions.entries()].find(([, oid]) => oid === id)[0];
    const base = twilio.calls.length;
    const c = await http("POST", `/api/orders/${id}/confirm-card-payment`, { ...user, body: { sessionId } });
    assert.equal(c.status, 409);
    await sleep(80);
    assert.equal(twilio.calls.length, base);
    assert.equal(store.orders.get(id).status, "cancelled");
    assert.ok(serverLogs.some(l => l.includes("CRITICAL") && l.includes("CANCELLED")));
  });

  await step("order privacy: customers only ever list their own orders", async () => {
    const mine = await http("GET", "/api/orders/mine", user);
    const theirs = await http("GET", "/api/orders/mine", other);
    assert.ok(mine.json.orders.length >= 3);
    assert.equal(theirs.json.orders.length, 0);
    assert.equal((await http("GET", "/api/orders", user)).status, 401, "customers cannot use the admin order list");
    assert.equal((await http("PUT", `/api/orders/${order1.id}/status`, { ...user, body: { status: "cancelled" } })).status, 401);
  });

  await step("customer order details are account-scoped and reflect the current saved status", async () => {
    const own = await http("GET", `/api/orders/${order1.id}`, user);
    assert.equal(own.status, 200);
    assert.equal(own.json.order.id, order1.id);
    assert.equal(own.json.order.status, store.orders.get(order1.id).status);
    assert.equal(own.json.order.items[0].name, store.orders.get(order1.id).items[0].name);
    assert.equal((await http("GET", `/api/orders/${order1.id}`, other)).status, 404);
    assert.equal((await http("GET", `/api/orders/${order1.id}`)).status, 401);
  });

  await step("input hardening: address is sanitised, quantity capped, bad bodies rejected", async () => {
    const r = await placeOrder({
      items: [{ productId: 1, qty: 5000 }],
      address: { line1: "  " + "x".repeat(500) + "  ", city: "London", postcode: "E1 6AN", evil: { $gt: "" }, __proto__: { polluted: true }, line2: 42 }
    });
    assert.equal(r.status, 201);
    const stored = store.orders.get(r.json.order.id);
    assert.deepEqual(Object.keys(stored.address).sort(), ["city", "line1", "postcode"]);
    assert.equal(stored.address.line1.length, 200);
    assert.equal(r.json.order.subtotal, 990, "qty capped at 99");
    assert.equal((await placeOrder({ address: { line1: "x", city: 5, postcode: "y" } })).status, 400);
    assert.equal((await placeOrder({ items: Array.from({ length: 101 }, () => ({ productId: 1, qty: 1 })) })).status, 400);
    assert.equal((await http("POST", "/api/auth/login", { body: { email: { $ne: "" }, password: { $ne: "" } } })).status, 400);
    assert.equal((await http("POST", "/api/auth/register", { body: { name: "A", email: "not-an-email", password: "longenough1" } })).status, 400);
  });

  await step("sold-out products are blocked at the catalogue, checkout and transaction lock, then restored", async () => {
    const historical = [...store.orders.values()][0];
    const before = store.orders.size;
    const sold = await http("PATCH", "/api/admin/products/1/availability", { ...admin, body:{available:false} });
    assert.equal(sold.status, 200); assert.equal(sold.json.available,false);
    assert.equal((await http("PATCH", "/api/admin/products/1/availability", { ...user, body:{available:true} })).status,401);
    const catalog = await http("GET", "/api/products"); assert.equal(catalog.status,200); assert.equal(catalog.json.products[0].available,false);
    const refused = await placeOrder(); assert.equal(refused.status,409); assert.match(refused.json.error,/Rice is sold out/); assert.equal(store.orders.size,before);
    store.productAvailable=true; store.sellOutAtLock=true;
    const raced = await placeOrder(); assert.equal(raced.status,409); assert.equal(store.orders.size,before,"a status change before the locked insert prevents the order");
    const restored = await http("PATCH", "/api/admin/products/1/availability", { ...admin, body:{available:true} });
    assert.equal(restored.status,200); assert.equal((await http("GET", "/api/products")).json.products[0].available,true);
    const purchased = await placeOrder(); assert.equal(purchased.status,201); assert.equal(store.orders.size,before+1);
    assert.equal(store.orders.get(historical.id).id,historical.id,"historical orders stay intact");
  });

  await step("size order uses its saved price, checks stock, and cancellation restores stock once", async () => {
    store.productVariations=[{id:101,product_id:1,size_name:"1.5kg",price:"6.99",stock_quantity:2,available:true}];
    const catalogue=await http("GET","/api/products");
    assert.equal(catalogue.status,200);assert.deepEqual(catalogue.json.products[0].variations.map(v=>[v.size,v.price,v.stock]),[["1.5kg",6.99,2]]);
    const noSize=await placeOrder({items:[{productId:1,qty:1}]});assert.equal(noSize.status,400);assert.match(noSize.json.error,/Choose a size/);
    const tooMany=await placeOrder({items:[{productId:1,variationId:101,qty:3}]});assert.equal(tooMany.status,409);
    const placed=await placeOrder({items:[{productId:1,variationId:101,qty:2}],paymentMethod:"card"});
    assert.equal(placed.status,201);assert.equal(placed.json.order.subtotal,13.98);
    assert.deepEqual(placed.json.order.items.map(i=>[i.size,i.price,i.qty]),[["1.5kg",6.99,2]]);
    assert.equal(store.productVariations[0].stock_quantity,0);
    const soldOut=await placeOrder({items:[{productId:1,variationId:101,qty:1}]});assert.equal(soldOut.status,409);
    const cancelled=await http("POST",`/api/orders/${placed.json.order.id}/cancel-card-checkout`,user);
    assert.equal(cancelled.status,200);assert.equal(store.productVariations[0].stock_quantity,2);
    await http("POST",`/api/orders/${placed.json.order.id}/cancel-card-checkout`,user);
    assert.equal(store.productVariations[0].stock_quantity,2,"repeated cancellation must not restock twice");
    store.productVariations=[];
  });

  await step("custom quantity catalogue configuration is published and returned without changing ordinary products", async () => {
    const catalog=(await http("GET","/api/products")).json;
    const rice=catalog.products.find(p=>p.id===1);
    assert.equal(rice.customQuantity,null);
    for(const unit of ["stone","KG"," kg "]){
      const invalid={categories:catalog.categories,products:catalog.products.map(p=>p.id===1?{...p,customQuantityEdited:true,customQuantity:{enabled:true,unit,unitPrice:2.5,stockQuantity:4,minQuantity:0.25,stepQuantity:0.125}}:p)};
      const rejected=await http("PUT","/api/products",{...admin,body:invalid});
      assert.equal(rejected.status,400,`authenticated admin cannot save unit ${JSON.stringify(unit)} by bypassing the UI`);
      assert.equal(store.customQuantities.length,0,"invalid unit never reaches inventory storage");
    }
    const payload={categories:catalog.categories,products:catalog.products.map(p=>p.id===1?{...p,customQuantityEdited:true,customQuantity:{enabled:true,unit:"kg",unitPrice:2.5,stockQuantity:4,minQuantity:0.25,stepQuantity:0.125}}:p)};
    const saved=await http("PUT","/api/products",{...admin,body:payload});assert.equal(saved.status,200,saved.text);
    const configured=(await http("GET","/api/products")).json.products.find(p=>p.id===1).customQuantity;
    assert.deepEqual(configured,{enabled:true,unit:"kg",unitPrice:2.5,stockQuantity:4,minQuantity:0.25,stepQuantity:0.125,available:true});
    assert.deepEqual((await http("GET","/api/products")).json.products.find(p=>p.id===2).variations.map(v=>v.label),["1.5kg","4kg"]);
    store.customQuantities[0].unit="KG";
    const legacy=(await http("GET","/api/products")).json.products.find(p=>p.id===1).customQuantity;
    assert.equal(legacy.unit,"KG","unsupported existing unit is returned unchanged, not normalized or rewritten");
    assert.equal(legacy.available,false,"unsupported existing configuration is marked unavailable");
    const blocked=await placeOrder({items:[{productId:1,purchaseMode:"custom_quantity",qty:"0.5",unit:"KG"}]});
    assert.equal(blocked.status,400,"unsupported existing configuration cannot be purchased");
    store.customQuantities[0].unit="kg";
  });

  await step("products with custom quantity enabled retain fixed-variation checkout", async () => {
    store.productVariations=[{id:221,product_id:2,size_name:"1.5kg",price:"6.99",stock_quantity:2,available:true}];
    store.customQuantities.push({product_id:2,enabled:true,unit:"kg",unit_price:"2.50",stock_quantity:"3.000",min_quantity:"0.250",step_quantity:"0.250"});
    const placed=await placeOrder({items:[{productId:2,variationId:221,qty:1}]});assert.equal(placed.status,201,placed.text);
    assert.deepEqual(placed.json.order.items.map(i=>[i.variationId,i.price,i.qty]),[[221,6.99,1]]);
    assert.equal(store.productVariations[0].stock_quantity,1);
    await http("POST",`/api/orders/${placed.json.order.id}/cancel-card-checkout`,user);
    assert.equal(store.productVariations[0].stock_quantity,2);
    store.productVariations=[];store.customQuantities=store.customQuantities.filter(c=>Number(c.product_id)!==2);
  });

  await step("custom quantity checkout validates precision, unit, minimum, step and stock using database prices", async () => {
    const request=(qty,extra={})=>placeOrder({items:[{productId:1,purchaseMode:"custom_quantity",qty,unit:"kg",price:0.01,...extra}]});
    assert.equal((await placeOrder({items:[{productId:1,qty:1}]})).status,400,"ordinary unit count cannot bypass enabled custom quantity mode");
    for(const qty of ["0.3750","0.1234",0.1234]) {const r=await request(qty);assert.equal(r.status,400,`reject ${qty} precision`);}
    assert.equal((await request("0.125")).status,400,"below minimum");
    assert.equal((await request("0.300")).status,400,"not aligned to step");
    assert.equal((await request("4.125")).status,409,"over available stock");
    assert.equal((await request("0.375",{unit:"g"})).status,400,"wrong unit");
    const before=Number(store.customQuantities[0].stock_quantity);
    const placed=await request("0.375");assert.equal(placed.status,201,placed.text);
    assert.equal(placed.json.order.subtotal,0.94,"server line total rounds to nearest penny using the configured price");
    assert.deepEqual(placed.json.order.items.map(i=>[i.customQuantity,i.customUnit,i.qty,i.unitPrice,i.lineTotal,i.lineTotalPence]),[[true,"kg","0.375",2.5,0.94,94]]);
    assert.equal(Number(store.customQuantities[0].stock_quantity),before-0.375);
    const sessionId=[...stripeSessions.entries()].find(([,id])=>id===placed.json.order.id)[0];
    const stripeItems=stripeSessionOptions.get(sessionId).line_items;
    assert.deepEqual([stripeItems[0].price_data.unit_amount,stripeItems[0].quantity,stripeItems[0].price_data.product_data.name],[94,1,"Rice (0.375 kg)"],"Stripe receives the rounded full line total as one unit and identifies the measured quantity");
    assert.equal(stripeItems.reduce((sum,line)=>sum+line.price_data.unit_amount*line.quantity,0),Math.round(placed.json.order.amountDue*100),"Stripe amount includes the complete amount due, including delivery");
    const restored=await http("POST",`/api/orders/${placed.json.order.id}/cancel-card-checkout`,user);assert.equal(restored.status,200);
    assert.equal(Number(store.customQuantities[0].stock_quantity),before);
    await http("POST",`/api/orders/${placed.json.order.id}/cancel-card-checkout`,user);
    assert.equal(Number(store.customQuantities[0].stock_quantity),before,"repeat cancellation restores stock exactly once");

    store.productVariations=[{id:331,product_id:2,size_name:"1.5kg",price:"6.99",stock_quantity:2,available:true}];
    const mixed=await placeOrder({items:[
      {productId:1,purchaseMode:"custom_quantity",qty:"0.5",unit:"kg",price:0.01},
      {productId:2,variationId:331,qty:1,price:0.01}
    ]});
    assert.equal(mixed.status,201,mixed.text);
    assert.equal(mixed.json.order.subtotal,8.24,"mixed custom and fixed-variation basket uses both authoritative prices");
    assert.deepEqual(mixed.json.order.items.map(item=>[item.customQuantity===true,item.variationId||null,item.qty,item.price]),[[true,null,"0.5",2.5],[false,331,1,6.99]]);
    const mixedSession=[...stripeSessions.entries()].find(([,id])=>id===mixed.json.order.id)[0];
    const mixedStripe=stripeSessionOptions.get(mixedSession).line_items;
    assert.deepEqual(mixedStripe.slice(0,2).map(line=>[line.price_data.unit_amount,line.quantity,line.price_data.product_data.name]),[[125,1,"Rice (0.5 kg)"],[699,1,"Sweet Beans — 1.5kg"]]);
    assert.equal(mixedStripe.reduce((sum,line)=>sum+line.price_data.unit_amount*line.quantity,0),Math.round(mixed.json.order.amountDue*100));
    assert.equal(Number(store.customQuantities[0].stock_quantity),before-0.5);
    assert.equal(store.productVariations[0].stock_quantity,1);
    await http("POST",`/api/orders/${mixed.json.order.id}/cancel-card-checkout`,user);
    assert.equal(Number(store.customQuantities[0].stock_quantity),before);
    assert.equal(store.productVariations[0].stock_quantity,2);
    await http("POST",`/api/orders/${mixed.json.order.id}/cancel-card-checkout`,user);
    assert.equal(Number(store.customQuantities[0].stock_quantity),before,"mixed order cancellation does not restore custom stock twice");
    assert.equal(store.productVariations[0].stock_quantity,2,"mixed order cancellation does not restore variation stock twice");
    store.productVariations=[];

    stripeCreateFails=true;
    const failedStripe=await placeOrder({items:[{productId:1,purchaseMode:"custom_quantity",qty:"0.5",unit:"kg"}]});
    stripeCreateFails=false;
    assert.equal(failedStripe.status,500,"Stripe session failure is returned without claiming payment");
    const failedOrder=[...store.orders.values()].at(-1);
    assert.equal(failedOrder.status,"cancelled");
    assert.equal(Number(store.customQuantities[0].stock_quantity),before,"Stripe session failure releases reserved custom stock");
  });

  await step("duplicate custom lines cannot oversell and failed order insert rolls back stock deduction", async () => {
    const before=Number(store.customQuantities[0].stock_quantity),ordersBefore=store.orders.size;
    const over=await placeOrder({items:[{productId:1,purchaseMode:"custom_quantity",qty:"2.5",unit:"kg"},{productId:1,purchaseMode:"custom_quantity",qty:"2",unit:"kg"}]});
    assert.equal(over.status,409);assert.equal(Number(store.customQuantities[0].stock_quantity),before);assert.equal(store.orders.size,ordersBefore);
    store.failOrderInsert=true;
    const failed=await placeOrder({items:[{productId:1,purchaseMode:"custom_quantity",qty:"0.5",unit:"kg"}]});
    assert.equal(failed.status,500);assert.equal(Number(store.customQuantities[0].stock_quantity),before,"transaction rollback restores custom stock");assert.equal(store.orders.size,ordersBefore);
    store.customQuantities=[];
  });

  await step(`customer session cookie is ${PRODUCTION ? "Secure + HttpOnly" : "HttpOnly"} (NODE_ENV=${process.env.NODE_ENV})`, async () => {
    const r = await http("POST", "/api/auth/login", { body: { email: "c@example.com", password: "password123" } });
    assert.equal(r.status, 200);
    const cookie = r.headers.get("set-cookie");
    assert.match(cookie, /HttpOnly/i);
    assert.equal(/;\s*Secure/i.test(cookie), PRODUCTION);
  });

  await step(`forgot-password ${PRODUCTION ? "never returns a reset link in production" : "keeps the dev-only link outside production"}`, async () => {
    const r = await http("POST", "/api/auth/forgot-password", { body: { email: "c@example.com" } });
    assert.equal(r.status, 200);
    assert.equal(!!r.json.devResetUrl, !PRODUCTION);
  });

  await step("rate limiting: repeated bad logins are throttled (429); contact form too", async () => {
    let last;
    for (let i = 0; i < 35; i++) last = await http("POST", "/api/auth/login", { body: { email: "c@example.com", password: "wrong-password" } });
    assert.equal(last.status, 429);
    let c;
    for (let i = 0; i < 10; i++) c = await http("POST", "/api/contact", { body: { name: "A", email: "bad", subject: "s", message: "m" } });
    assert.equal(c.status, 429);
  });

  await step("server logs never contain a customer phone number or SMS text", async () => {
    const all = serverLogs.join("\n");
    assert.ok(!/7739320205|07739|7739 320205|0207 946|7946 0958/.test(all), "phone number found in server logs");
    assert.ok(!all.includes("Thank you for shopping with us!"), "SMS text found in server logs");
    assert.ok(!all.includes("twilio-test-token"), "secret found in server logs");
  });

  await step("newsletter consent is explicit, duplicates are blocked, and the first-order code is applied once at checkout", async () => {
    assert.equal(store.newsletterSubscribers.length,0,"an existing account is not automatically added to marketing");
    const rejected=await http("POST","/api/newsletter/subscribe",{body:{email:OTHER.email,consent:false}});
    assert.equal(rejected.status,400);
    const subscribed=await http("POST","/api/newsletter/subscribe",{body:{email:OTHER.email,consent:true}});
    assert.equal(subscribed.status,200);
    assert.equal(store.newsletterSubscribers.length,1);
    assert.equal(store.newsletterConsentEvents.length,1);
    assert.equal(store.newsletterConsentEvents[0].source,"website_footer");
    const coupon=store.newsletterSubscribers[0].first_order_coupon_code;
    assert.match(coupon,/^SWIFT5-[A-F0-9]{10}$/);
    const duplicate=await http("POST","/api/newsletter/subscribe",{body:{email:OTHER.email,consent:true}});
    assert.equal(duplicate.status,200);assert.equal(duplicate.json.alreadySubscribed,true);assert.equal(store.newsletterSubscribers.length,1);
    const valid=await http("POST","/api/newsletter/validate-offer",{...other,body:{code:coupon}});
    assert.equal(valid.status,200);assert.equal(valid.json.valid,true);assert.equal(valid.json.discountPercent,5);
    const before=store.orders.size,placed=await placeOrder({newsletterCouponCode:coupon},other);
    assert.equal(placed.status,201);assert.equal(placed.json.order.newsletterDiscount,0.5);
    assert.equal(placed.json.order.total,Math.round((placed.json.order.subtotal-0.5+placed.json.order.deliveryFee)*100)/100);
    assert.equal(store.newsletterSubscribers[0].coupon_redeemed_order_id,placed.json.order.id);
    const reused=await placeOrder({newsletterCouponCode:coupon},other);
    assert.equal(reused.status,400);assert.equal(store.orders.size,before+1);
  });

  await step("custom quantity coupon, points, delivery and Stripe totals preserve checkout rules", async () => {
    const third={cookie:"session=thirdtoken"};
    const subscribed=await http("POST","/api/newsletter/subscribe",{body:{email:THIRD.email,consent:true}});
    assert.equal(subscribed.status,200);
    const coupon=store.newsletterSubscribers.find(row=>row.email===THIRD.email).first_order_coupon_code;
    store.customQuantities.push({product_id:1,enabled:true,unit:"kg",unit_price:"2.50",stock_quantity:"3.000",min_quantity:"0.250",step_quantity:"0.250"});
    const priorPoints=testPointsBalance;
    testPointsBalance=1000;
    const placed=await placeOrder({items:[{productId:1,purchaseMode:"custom_quantity",qty:"1.000",unit:"kg",price:0.01,stock:999}],newsletterCouponCode:coupon,pointsToUse:20},third);
    assert.equal(placed.status,201,placed.text);
    const order=placed.json.order;
    assert.equal(order.subtotal,2.5,"subtotal uses the database unit price and measured quantity");
    assert.equal(order.newsletterDiscount,0.13,"5% coupon rounds to the nearest penny");
    assert.equal(order.deliveryFee,5.99,"existing delivery charge is applied to the custom quantity order");
    assert.equal(order.total,8.36,"order total includes custom line, coupon and delivery");
    assert.equal(order.pointsUsed,20);
    assert.equal(order.pointsValue,2);
    assert.equal(order.amountDue,6.36);
    assert.equal(order.pointsDeducted,false,"points are held until the card payment is verified");
    assert.equal(testPointsBalance,1000,"creating a card checkout does not debit points early");
    assert.deepEqual(order.items.map(item=>[item.customQuantity,item.qty,item.customUnit,item.unitPrice,item.lineTotal]),[[true,"1","kg",2.5,2.5]]);
    const sessionId=[...stripeSessions.entries()].find(([,id])=>id===order.id)[0];
    const stripeItems=stripeSessionOptions.get(sessionId).line_items;
    assert.equal(stripeItems.length,1,"coupon and points are consolidated with delivery into the authoritative amount due");
    assert.deepEqual([stripeItems[0].price_data.currency,stripeItems[0].price_data.unit_amount,stripeItems[0].quantity],["gbp",636,1]);
    assert.match(stripeItems[0].price_data.product_data.name,/newsletter 5% offer/);
    assert.match(stripeItems[0].price_data.product_data.name,/£2\.00 paid with points/);
    assert.equal(stripeItems.reduce((sum,line)=>sum+line.price_data.unit_amount*line.quantity,0),636);
    assert.equal(store.newsletterSubscribers.find(row=>row.email===THIRD.email).coupon_redeemed_order_id,order.id);
    const confirmed=await http("POST",`/api/orders/${order.id}/confirm-card-payment`,{...third,body:{sessionId}});
    assert.equal(confirmed.status,200,confirmed.text);
    assert.equal(store.orders.get(order.id).points_deducted,true);
    assert.equal(store.orders.get(order.id).status,"pending");
    assert.equal(testPointsBalance,980,"verified payment deducts the saved 20-point amount exactly once");
    testPointsBalance=priorPoints;
    store.customQuantities=[];
  });

  await step("delivery zones recalculate the current fee for checkout and Stripe", async () => {
    try {
      testDeliveryFee=4.25;
      const estimate=await http("GET","/api/checkout/delivery-estimate?subtotal=10&postcode=E1%206AN",user);
      assert.equal(estimate.status,200,estimate.text);
      assert.equal(estimate.json.deliveryFee,4.25);
      const uncovered=await http("GET","/api/checkout/delivery-estimate?subtotal=101&postcode=N1%201AA",user);
      assert.equal(uncovered.status,400);
      testDeliveryFee=7.50;
      const placed=await placeOrder();
      assert.equal(placed.status,201,placed.text);
      const order=placed.json.order;
      assert.equal(order.deliveryFee,7.50);
      const sessionId=[...stripeSessions.entries()].find(([,id])=>id===order.id)[0];
      const lines=stripeSessionOptions.get(sessionId).line_items;
      assert.equal(lines.reduce((sum,line)=>sum+line.price_data.unit_amount*line.quantity,0),Math.round(order.amountDue*100));
    } finally { testDeliveryFee=5.99; }
  });
  out(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch(e => { out("HARNESS ERROR:", e && e.stack || e); process.exit(2); });
