// MyShopSwift — backend
//
// Adds to the original catalogue API:
//   - customer accounts (register/login) via httpOnly session cookies
//   - order placement, with server-side price recalculation
//   - Card payment via Stripe Checkout and reward points
//   - admin endpoints to manage orders and view customers
//
// Storage is three flat JSON files in data/ — fine for a small shop,
// not a real database. See README.md before scaling this up.

require("dotenv").config();

const express = require("express");
const cookieParser = require("cookie-parser");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const path = require("path");
const email = require("./email");
const smsLib = require("./sms");
const { normaliseUkCheckoutPhone } = require("./uk-phone");
const { createNewsletter } = require("./newsletter");
const { Pool } = require("pg");
const CustomQuantity = require("./custom-quantity");

const db = new Pool({
 connectionString: process.env.DATABASE_URL,
  ssl: {
    rejectUnauthorized: false
  }
});

// notifications.js, rewards.js, and flyers.js are all Postgres-backed (see
// each file), so all three are required after `db` exists instead of
// alongside the other requires above.
const notifications = require("./notifications")(db);
const rewards = require("./rewards")(db);
// Clubcard (digital membership card) is an identity layer on top of the rewards
// system above — it never stores points itself. See clubcard.js.
const clubcard = require("./clubcard")({ db, rewards });
// Today's Fast Picks: an admin-curated, schedulable list of existing catalogue
// products shared by the website and the mobile app. See fast-picks.js.
const fastPicks = require("./fast-picks")({ db, broadcast: (name, payload) => broadcastEvent(name, payload) });
// Image storage: new uploads go to Cloudinary (cloudinary.js / image-store.js);
// PostgreSQL only keeps references and metadata for them.
const imageStore = require("./image-store")({ db });
const flyers = require("./flyers")(db, imageStore);

// Customer SMS notifications (see order-sms.js). getOrderById is a function
// declaration further down, so it's safe to reference from here.
const orderSms = require("./order-sms")({ db, getOrderById: id => getOrderById(id) });

// Admin photo uploads for products/categories (see product-images.js).
const productImages = require("./product-images")(db, imageStore);

db.query("SELECT NOW()")
  .then(() => {
    console.log("PostgreSQL database connected");
    return Promise.all([
      ensureProductVariationsSchema(),
      orderSms.ensureSchema(),      // creates sms_notifications if missing; never throws
      imageStore.ensureSchema(),    // creates image_assets / image_migrations (+ flyer columns) if missing
      newsletter.ensureSchema(),
      rewards.ensureSchema(),       // creates rewards_order_processing if missing; never throws
      orderPayments.ensureSchema().catch(error => console.error("[payments] Could not create order_payment_confirmations:", error.message))
    ]);
  })
  .then(async () => {
    // Clubcard: create tables if missing, then give every existing customer
    // without a card one. Idempotent; reward balances are never touched.
    // Fast Picks first, so a Clubcard problem can never keep it offline (and vice versa).
    const picksSchema = await fastPicks.ensureSchema();
    if (picksSchema.ok) console.log(`[fast-picks] Ready (timezone ${fastPicks.timezone()})`);
    const schema = await clubcard.ensureSchema();
    if (!schema.ok) return;
    const stats = await clubcard.backfillMissing();
    if (stats.missing) console.log(`[clubcard] Backfill: ${stats.created} card(s) created for ${stats.missing} customer(s) without one${stats.failed ? `, ${stats.failed} failed` : ""}${stats.skipped ? ` (${stats.skipped})` : ""}`);
  })
  .catch(err => console.error("PostgreSQL connection failed:", err.message));

// A forgotten .catch() on a fire-and-forget task must never take the whole
// shop down (Node exits on unhandled rejections by default).
process.on("unhandledRejection", reason => {
  console.error("[process] Unhandled promise rejection:", reason && reason.message ? reason.message : reason);
});


const app = express();

// Express 4 does not forward a rejected promise from an async route handler: an await outside a
// try/catch left the request hanging until the client timed out. This hands such rejections to the
// error handler at the bottom of this file (a clean JSON 500) instead. Handlers that already
// catch their own errors behave exactly as before.
{
  const Layer = require("express/lib/router/layer");
  Layer.prototype.handle_request = function handleRequest(req, res, next) {
    const fn = this.handle;
    if (fn.length > 3) return next(); // error-handling middleware is not part of the normal chain
    try {
      const result = fn(req, res, next);
      if (result && typeof result.catch === "function") result.catch(next);
    } catch (err) { next(err); }
  };
}

const PORT = process.env.PORT || 3000;
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || "";
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || "";
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || "";
const PUBLIC_URL = process.env.PUBLIC_URL || `http://localhost:${PORT}`;
const IS_PRODUCTION = process.env.NODE_ENV === "production";

// The app sits behind Render's reverse proxy — without this, req.ip and
// req.secure would reflect the proxy, not the real client, which would
// break the per-IP admin rate limiting below.
app.set("trust proxy", 1);

// Baseline browser protections for every response (pages, API and images). Deliberately small:
// no Content-Security-Policy here, because the storefront and dashboard rely on inline scripts.
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");   // the admin dashboard cannot be framed by another site
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
});

const stripe = STRIPE_SECRET_KEY ? require("stripe")(STRIPE_SECRET_KEY) : null;

// Payment verification before delivery (see order-payments.js). Reads `stripe`
// at call time, so it always sees the client configured above.
const orderPayments = require("./order-payments")({ db, getStripe: () => stripe });

// products.json, users.json, orders.json, password-resets.json, and
// contact-messages.json are no longer read or written anywhere in this
// file — every one of them is migrated to Postgres. Their constants are
// deliberately removed rather than left dangling, so nothing here
// misleadingly implies JSON is still authoritative for any of them.
const CONTACT_INBOX_EMAIL = process.env.CONTACT_INBOX_EMAIL || process.env.SMTP_USER || "";
const newsletter = createNewsletter({
  db, mailer: email, publicUrl: PUBLIC_URL, contactEmail: CONTACT_INBOX_EMAIL,
  adminEmail: ADMIN_EMAIL, deliveryWebhookSecret: process.env.NEWSLETTER_DELIVERY_WEBHOOK_SECRET || "",
  sendRateMs: Number(process.env.NEWSLETTER_SEND_INTERVAL_MS || 1000),
  retryLimit: Number(process.env.NEWSLETTER_RETRY_LIMIT || 3)
});

if (!stripe) {
  console.warn("NOTE: STRIPE_SECRET_KEY not set — card payments are disabled.");
}
if (!ADMIN_EMAIL) {
  console.warn("NOTE: ADMIN_EMAIL not set — new-order emails will be skipped (dashboard/browser notifications still work).");
}
if (!imageStore.config.configured) {
  console.warn("NOTE: Cloudinary isn't configured (CLOUDINARY_CLOUD_NAME / CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET missing) — admin photo and flyer uploads will be refused until it is. Existing images keep displaying.");
}
imageStore.config.problems.forEach(p => console.warn("NOTE: Cloudinary config problem — " + p));
if (orderSms.config.problems.length) {
  console.warn("NOTE: SMS is OFF because of a configuration problem — customer SMS notifications are not being sent. Email is unaffected.");
  orderSms.config.problems.forEach(p => console.warn("NOTE: SMS config problem — " + p));
} else if (!orderSms.config.configured) {
  console.warn("NOTE: SMS isn't configured (TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN and TWILIO_FROM or TWILIO_MESSAGING_SERVICE_SID missing, or SMS_ENABLED=false) — customer SMS notifications are off. Email is unaffected.");
}

// ---------- Stripe Webhook (must come BEFORE express.json) ----------
app.post("/api/stripe-webhook", express.raw({ type: "application/json" }), async (req, res) => {
  if (!stripe || !STRIPE_WEBHOOK_SECRET) {
    return res.status(400).send("Webhook not configured");
  }

  const sig = req.headers["stripe-signature"];
  let event;

  try {
    event = stripe.webhooks.constructEvent(req.body, sig, STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error("Webhook signature verification failed:", err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  if (event.type === "checkout.session.completed") {
    const session = event.data.object;
    const orderId = session.metadata?.orderId;

    if (orderId && session.payment_status === "paid") {
      try {
        const order = await getOrderById(orderId);

        if (order && order.status === "awaiting_payment") {
          await finalizeVerifiedCardPayment(order, session.id, "webhook");
          console.log(`Order ${orderId} confirmed via webhook`);
        } else if (order && order.status === "cancelled") {
          await orderPayments.recordConfirmation(order.id, "webhook", session.id);
          // Customer paid for an order that was cancelled meanwhile. Nothing is
          // changed or sent to the customer, but it must not go unnoticed.
          console.warn(`[webhook] CRITICAL: payment received for CANCELLED order ${order.id.slice(0, 8)} — refund or reinstate it manually in Stripe/admin`);
        }
      } catch (error) {
        console.error("[webhook] Failed to process checkout.session.completed:", error.message);
        // Answering 200 here told Stripe "all done", so it never retried and a
        // paid order could stay "awaiting_payment" forever after a transient
        // database error. A 5xx makes Stripe retry; everything above is
        // idempotent, so a retry is safe.
        return res.status(500).send("Webhook processing failed");
      }
    }
  } else if (event.type === "checkout.session.expired") {
    const orderId = event.data.object.metadata?.orderId;
    if (orderId) {
      try {
        const order = await getOrderById(orderId);
        if (order && order.status === "awaiting_payment") {
          await cancelOrderAndRestockVariations(order.id);
          if (order.newsletterCouponCode) await newsletter.releaseCoupon(order.id);
          console.log("Expired card checkout closed for order " + order.id.slice(0, 8));
        }
      } catch (error) {
        console.error("[webhook] Failed to close expired checkout:", error.code || "database_error");
        return res.status(500).send("Webhook processing failed");
      }
    }
  }

  res.json({ received: true });
});

// Delivery reports from the SMS provider (Twilio posts here as each message
// moves queued -> sent -> delivered/undelivered). Only accepted when the
// X-Twilio-Signature header proves the request really came from Twilio.
app.post("/api/sms/twilio-status", express.urlencoded({ extended: false, limit: "20kb" }), async (req, res) => {
  const cfg = orderSms.config;
  if (!cfg.configured || !cfg.statusCallbackUrl) return res.status(404).end();
  if (!smsLib.validateTwilioSignature(cfg.authToken, cfg.statusCallbackUrl, req.body || {}, req.headers["x-twilio-signature"])) {
    return res.status(403).end();
  }
  try {
    await orderSms.handleStatusCallback(req.body || {});
    res.status(204).end();
  } catch (error) {
    console.error("[sms] Failed to record delivery report:", smsLib.redact(error.message));
    res.status(500).end();
  }
});

// Normal JSON body parser (must come AFTER the webhook route)
app.use(express.json({ limit: "2mb" }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, "public")));

// Brand flyers uploaded before the Cloudinary migration are still served from
// Postgres here (read-only) until they've been migrated; once a flyer is in
// Cloudinary this URL redirects to it. See flyers.js.
// Served publicly here — the files themselves aren't sensitive, only
// uploading/deleting them is.
app.get("/uploads/flyers/:id", async (req, res) => {
  try {
    const image = await flyers.getImage(req.params.id);
    if (!image) return res.status(404).end();
    if (image.redirectUrl) { // already in Cloudinary: old URLs keep working
      res.set("Cache-Control", "public, max-age=3600");
      return res.redirect(302, image.redirectUrl);
    }
    res.set("Content-Type", image.mimeType);
    res.set("Cache-Control", "public, max-age=86400");
    res.send(image.imageData);
  } catch (error) {
    console.error("[flyers] Failed to load flyer image:", error.message);
    res.status(500).end();
  }
});

// OLD product/category photo URLs (/uploads/products/<id>.<ext>), from before
// the move to Cloudinary. Read-only: images that haven't been migrated yet are
// still served from the product_images table; once an image has been migrated
// AND verified, its old URL redirects to the Cloudinary copy. New uploads never
// use this route.
app.get("/uploads/products/:file", async (req, res) => {
  try {
    const image = await productImages.resolveLegacy(req.params.file);
    if (!image) return res.status(404).end();
    if (image.redirectUrl) {
      res.set("Cache-Control", "public, max-age=3600");
      return res.redirect(302, image.redirectUrl);
    }
    res.set({
      "Content-Type": image.mimeType,
      "Content-Length": image.data.length,
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox"
    });
    res.send(image.data);
  } catch (error) {
    console.error("[product-images] Failed to load image:", error.message);
    res.status(500).end();
  }
});

const SESSION_MAX_AGE = 30 * 24 * 60 * 60 * 1000;

// Creates a session row in PostgreSQL and returns the raw token (not a
// Promise — callers must `await` this, which every caller below does).
async function createSession(userId) {
  const token = crypto.randomBytes(32).toString("hex");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_MAX_AGE);

  await db.query(
    `INSERT INTO sessions (token, user_id, expires_at, created_at)
     VALUES ($1, $2, $3, $4)`,
    [token, userId, expiresAt, now]
  );

  return token;
}

// ---------- auth middleware ----------
async function attachUser(req, res, next) {
  // Web keeps using the httpOnly cookie exactly as before. Native apps have
  // no cookie jar shared with a browser, so they send the same session
  // token as a Bearer header instead — checked only when no cookie is
  // present, so nothing about existing web behaviour changes.
  const authHeader = req.headers.authorization || "";
  const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
  const token = req.cookies.session || bearerToken;

  if (!token) {
    req.user = null;
    return next();
  }

  try {
    const result = await db.query(
      `SELECT
        u.id,
        u.name,
        u.email,
        u.password_hash,
        u.phone,
        u.email_verified,
        u.created_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token = $1
         AND s.expires_at > NOW()
       LIMIT 1`,
      [token]
    );

    if (result.rows.length === 0) {
      req.user = null;
      return next();
    }

    req.user = rowToUser(result.rows[0]);

    next();

  } catch (error) {
    console.error("[auth] Failed to load session:", error.message);
    req.user = null;
    next();
  }
}


app.use(attachUser);

function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: "Please log in first" });
  next();
}

// ---------- Admin auth ----------
// Single authorized admin account (info@myshopswift.co.uk), stored as one
// row in `admin_auth` (id is always 1 — see add-admin-auth.sql). The
// permanent password lives only as a bcrypt hash in that row; temporary
// setup/reset credentials live only as a SHA-256 hash with an expiry and a
// single-use flag on the same row. Admin sessions are separate rows in
// `admin_sessions`, referenced by an httpOnly cookie — the old shared
// ADMIN_KEY header is gone; every admin route below now goes through
// requireAdmin, which is the server-side authority these checks can't be
// bypassed by anything sent from the client.

const ADMIN_SESSION_MAX_AGE_MS = 12 * 60 * 60 * 1000; // 12 hours
const ADMIN_TEMP_CRED_TTL_MS = 20 * 60 * 1000; // 20 minutes — within the requested 15-30 min window
const ADMIN_TEMP_CRED_BYTES = 12; // -> 24 hex chars, plenty of entropy for a one-time password

function hashAdminToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

// Lazily creates the singleton admin_auth row the first time it's needed
// (fresh deploys / first request after this migration), rather than
// requiring a separate seed script. No password is set on creation — the
// admin must go through "Generate password" first-time setup.
async function getAdminAuth() {
  const existing = await db.query(`SELECT * FROM admin_auth WHERE id = 1 LIMIT 1`);
  if (existing.rows.length) return existing.rows[0];

  await db.query(
    `INSERT INTO admin_auth (id, email, password_hash, temp_hash, temp_expires_at, temp_used, updated_at)
     VALUES (1, $1, NULL, NULL, NULL, true, NOW())
     ON CONFLICT (id) DO NOTHING`,
    [ADMIN_EMAIL]
  );
  const created = await db.query(`SELECT * FROM admin_auth WHERE id = 1 LIMIT 1`);
  return created.rows[0];
}

async function createAdminSession() {
  const token = crypto.randomBytes(32).toString("hex");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ADMIN_SESSION_MAX_AGE_MS);
  await db.query(
    `INSERT INTO admin_sessions (token, expires_at, created_at, otp_verified) VALUES ($1, $2, $3, true)`,
    [token, expiresAt, now]
  );
  return token;
}

function setAdminSessionCookie(res, token) {
  res.cookie("admin_session", token, {
    httpOnly: true,
    sameSite: "lax",
    secure: IS_PRODUCTION,
    maxAge: ADMIN_SESSION_MAX_AGE_MS
  });
}

// Server-side authority for every protected admin route (and the SSE
// stream below — EventSource sends cookies automatically for same-origin
// requests, so the stream no longer needs a key in the URL). Never trusts
// anything the client claims about its own role.
async function requireAdmin(req, res, next) {
  const token = req.cookies.admin_session;
  if (!token) return res.status(401).json({ error: "Admin login required" });
  try {
    const result = await db.query(
      `SELECT token FROM admin_sessions WHERE token = $1 AND expires_at > NOW() AND otp_verified = true LIMIT 1`,
      [token]
    );
    if (!result.rows.length) return res.status(401).json({ error: "Admin login required" });
    next();
  } catch (error) {
    console.error("[admin-auth] Failed to verify admin session:", error.message);
    res.status(500).json({ error: "Could not verify admin session" });
  }
}

// Newsletter admin endpoints share the existing cookie-based admin auth.
newsletter.mount(app, { requireAdmin, requireAuth });

// ---------- Admin rate limiting ----------
// Simple in-memory sliding-window limiter — no new dependency needed, and
// this single-instance app doesn't need attempts to survive a restart.
// Applied to every admin auth endpoint (login, first-time setup request,
// forgot-password, and completing a setup/reset) to slow brute-forcing.
const adminRateLimitHits = new Map(); // ip -> { count, windowStart }
const ADMIN_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const ADMIN_RATE_LIMIT_MAX = 10;

function adminRateLimit(req, res, next) {
  const ip = req.ip || "unknown";
  const now = Date.now();
  const entry = adminRateLimitHits.get(ip);
  if (!entry || now - entry.windowStart > ADMIN_RATE_LIMIT_WINDOW_MS) {
    adminRateLimitHits.set(ip, { count: 1, windowStart: now });
    return next();
  }
  entry.count++;
  if (entry.count > ADMIN_RATE_LIMIT_MAX) {
    return res.status(429).json({ error: "Too many attempts — please try again later" });
  }
  next();
}

// Periodic sweep so the map doesn't grow forever on a long-running process.
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of adminRateLimitHits) {
    if (now - entry.windowStart > ADMIN_RATE_LIMIT_WINDOW_MS) adminRateLimitHits.delete(ip);
  }
}, ADMIN_RATE_LIMIT_WINDOW_MS).unref();

// Same idea as adminRateLimit above, for the public customer endpoints that
// had no throttling at all (login, registration, password reset, contact).
function makeRateLimiter({ windowMs, max }) {
  const hits = new Map(); // ip -> { count, windowStart }
  setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of hits) if (now - entry.windowStart > windowMs) hits.delete(ip);
  }, windowMs).unref();
  return function (req, res, next) {
    const ip = req.ip || "unknown";
    const now = Date.now();
    const entry = hits.get(ip);
    if (!entry || now - entry.windowStart > windowMs) {
      hits.set(ip, { count: 1, windowStart: now });
      return next();
    }
    entry.count++;
    if (entry.count > max) return res.status(429).json({ error: "Too many attempts — please try again later" });
    next();
  };
}
const loginRateLimit = makeRateLimiter({ windowMs: 15 * 60 * 1000, max: 30 });
const registerRateLimit = makeRateLimiter({ windowMs: 60 * 60 * 1000, max: 15 });
const accountEmailRateLimit = makeRateLimiter({ windowMs: 15 * 60 * 1000, max: 15 }); // forgot/reset/verify/resend
const contactRateLimit = makeRateLimiter({ windowMs: 60 * 60 * 1000, max: 8 });

const PAYMENT_METHOD_LABELS = { card: "Pay by Card", points: "Pay by Point", cod: "Legacy payment" };
const fmtGBP = n => "£" + Number(n).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Single entry point for "an order just became real" — called from every
// place an order can be confirmed (points-only at creation, card
// payment via the Stripe webhook, and card payment via the client-side
// confirm endpoint as a fallback if the webhook isn't configured). Those
// three paths can race or overlap for the same order; createIfNew()'s
// dedupeKey ensures only the first one to arrive actually creates a
// notification, broadcasts it, or sends an email — the rest are no-ops.
async function notifyNewOrder(order) {
  const firstName = (order.customerName || "A customer").split(" ")[0];
  const shortId = order.id.slice(0, 8);
  const paymentLabel = PAYMENT_METHOD_LABELS[order.paymentMethod] || order.paymentMethod;

  let notification, created;
  try {
    ({ notification, created } = await notifications.createIfNew({
      type: "new_order",
      title: `New Order — ${firstName} placed order ${shortId}`,
      message: `Total: ${fmtGBP(order.total)} • Payment: ${paymentLabel} • Status: ${order.status}`,
      orderId: order.id,
      customerId: order.userId,
      dedupeKey: `new_order:${order.id}`
    }));
  } catch (error) {
    // The order itself is already saved by the time this runs — a
    // notification failure must never be treated as an order failure.
    console.error("[notifications] Failed to record new-order notification:", error.message);
    return;
  }

  if (!created) return; // already notified for this order — nothing more to do

  notifications.broadcast("new-order", {
    id: notification.id,
    title: notification.title,
    message: notification.message,
    orderId: order.id,
    createdAt: notification.createdAt,
    unreadCount: await notifications.unreadCount().catch(() => 0)
  });

  if (ADMIN_EMAIL) {
    // Fire-and-forget: email latency (or an SMTP outage) must never delay
    // or fail the customer's order — the order is already saved by the
    // time this function runs. email.sendMail() itself never throws (see
    // email.js), so this is a courtesy catch, not the safety net.
    email.sendMail({
      to: ADMIN_EMAIL,
      subject: `New MyShopSwift Order ${shortId}`,
      text: `New order received!\n\nCustomer: ${order.customerName}\nOrder ID: ${shortId}\nTotal: ${fmtGBP(order.total)}\nPayment method: ${paymentLabel}\nOrder status: ${order.status}\n\nView it in the admin dashboard: ${PUBLIC_URL}/admin.html`,
      html: `
        <p><strong>New order received!</strong></p>
        <p>
          Customer: ${email.escapeHtml(order.customerName)}<br>
          Order ID: ${shortId}<br>
          Total: ${fmtGBP(order.total)}<br>
          Payment method: ${paymentLabel}<br>
          Order status: ${order.status}
        </p>
        <p><a href="${PUBLIC_URL}/admin.html">View order in admin dashboard</a></p>
      `
    }).catch(e => console.error("[notifications] admin order email failed:", e.message));
  }
}

function publicUser(u) {
  if (!u) return null;
  const { passwordHash, ...rest } = u;
  return rest;
}

// ---------- user lookups (Postgres — the "users" table is the source of
// truth since registration/login write there; users.json is not kept in
// sync and must not be read for anything post-migration) ----------
function rowToUser(row) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    passwordHash: row.password_hash,
    phone: row.phone || "",
    emailVerified: !!row.email_verified,
    createdAt: row.created_at
  };
}

async function getAllUsers() {
  const result = await db.query(
    `SELECT id, name, email, password_hash, phone, email_verified, created_at FROM users`
  );
  return result.rows.map(rowToUser);
}

async function getUserById(id) {
  const result = await db.query(
    `SELECT id, name, email, password_hash, phone, email_verified, created_at FROM users WHERE id = $1 LIMIT 1`,
    [id]
  );
  return result.rows.length ? rowToUser(result.rows[0]) : null;
}

async function getUserByEmail(email) {
  const result = await db.query(
    `SELECT id, name, email, password_hash, phone, email_verified, created_at FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1`,
    [email]
  );
  return result.rows.length ? rowToUser(result.rows[0]) : null;
}

// Updates a user's saved phone number — called after an order is placed so
// future checkouts can prefill it. Never overwrites with an empty value.
async function saveUserPhoneIfMissing(userId, phone) {
  if (!phone) return;
  await db.query(
    `UPDATE users SET phone = $1 WHERE id = $2 AND (phone IS NULL OR phone = '')`,
    [phone, userId]
  );
}

// ---------- order storage (Postgres — matches the verified "orders" table
// schema: items/address are jsonb columns, so pg hands them back already
// parsed; numeric columns come back as strings from pg and are normalized
// to JS numbers here so the rest of the app can keep doing plain arithmetic
// on them exactly as it did with the JSON file) ----------
function rowToOrder(row) {
  return {
    id: row.id,
    userId: row.user_id,
    customerName: row.customer_name,
    customerEmail: row.customer_email,
    phone: row.phone || "",
    items: row.items,
    subtotal: row.subtotal !== null && row.subtotal !== undefined ? Number(row.subtotal) : Number(row.total),
    newsletterDiscount: Number(row.newsletter_discount || 0),
    newsletterCouponCode: row.newsletter_coupon_code || "",
    deliveryFee: row.delivery_fee !== null && row.delivery_fee !== undefined ? Number(row.delivery_fee) : 0,
    deliveryFreeReason: row.delivery_free_reason || null,
    total: Number(row.total),
    pointsUsed: row.points_used !== null ? Number(row.points_used) : 0,
    pointsValue: row.points_value !== null ? Number(row.points_value) : 0,
    amountDue: row.amount_due !== null ? Number(row.amount_due) : 0,
    pointsDeducted: !!row.points_deducted,
    paymentMethod: row.payment_method,
    address: row.address,
    orderNote: row.order_note || "",
    status: row.status,
    placedEmailSent: !!row.placed_email_sent,
    paymentEmailSent: !!row.payment_email_sent,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at
  };
}

async function insertOrder(order, queryable = db) {
  await queryable.query(
    `INSERT INTO orders (
      id, user_id, customer_name, customer_email, phone, items, subtotal,
      delivery_fee, delivery_free_reason, total,
      points_used, points_value, amount_due, points_deducted,
      payment_method, address, order_note, status, created_at, newsletter_discount, newsletter_coupon_code
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
    [
      order.id, order.userId, order.customerName, order.customerEmail, order.phone || "",
      JSON.stringify(order.items), order.subtotal, order.deliveryFee, order.deliveryFreeReason,
      order.total, order.pointsUsed, order.pointsValue,
      order.amountDue, order.pointsDeducted, order.paymentMethod,
      JSON.stringify(order.address), order.orderNote, order.status, order.createdAt,
      order.newsletterDiscount || 0, order.newsletterCouponCode || null
    ]
  );
}

// Lock every product until its order row has been inserted. If an admin is
// changing availability concurrently, PostgreSQL serializes that update with
// this check: either the order commits while the item is available, or this
// transaction observes sold_out and refuses the order.
async function insertOrderIfProductsAvailable(order) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    if (order.newsletterCouponCode) {
      const coupon = await client.query(`SELECT s.id,s.coupon_redeemed_order_id FROM newsletter_subscribers s
        WHERE s.first_order_coupon_code=$1 AND s.email=LOWER($2) AND s.status='active' AND s.consent_at IS NOT NULL
          AND NOT EXISTS(SELECT 1 FROM newsletter_suppressions x WHERE x.email=s.email) FOR UPDATE`,
      [order.newsletterCouponCode, order.customerEmail]);
      if (!coupon.rows[0] || coupon.rows[0].coupon_redeemed_order_id) {
        await client.query("ROLLBACK");
        return { unavailableProduct: null, couponError: "That offer code is invalid, already used, or not eligible for this account" };
      }
      const prior = await client.query(`SELECT 1 FROM orders WHERE user_id=$1 AND status<>'cancelled' LIMIT 1`, [order.userId]);
      if (prior.rows.length) {
        await client.query("ROLLBACK");
        return { unavailableProduct: null, couponError: "The 5% offer is only valid on your first order" };
      }
    }
    const ids = [...new Set(order.items.map(item => Number(item.productId)))].sort((a,b)=>a-b);
    const result = await client.query(
      `SELECT id, name, price, available FROM products WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE`,
      [ids]
    );
    const byId = new Map(result.rows.map(row => [Number(row.id), row]));
    const customItems = order.items.filter(item => item.customQuantity === true);
    const customRows = new Map();
    for (const productId of [...new Set(customItems.map(item => Number(item.productId)))].sort((a,b)=>a-b)) {
      const locked = await client.query(`SELECT product_id,enabled,unit,unit_price,stock_quantity,min_quantity,step_quantity FROM product_custom_quantities WHERE product_id=$1 FOR UPDATE`, [productId]);
      if (locked.rows[0]) customRows.set(productId, locked.rows[0]);
    }
    const customTotals = new Map();
    for (const item of order.items) {
      const product = byId.get(Number(item.productId));
      if (!product || product.available === false) {
        await client.query("ROLLBACK");
        return { unavailableProduct: product ? product.name : item.name };
      }
      if (item.customQuantity === true) {
        const configRow = customRows.get(Number(item.productId));
        const config = configRow && {
          enabled: configRow.enabled === true, unit: configRow.unit, unitPrice: configRow.unit_price,
          stockQuantity: configRow.stock_quantity, minQuantity: configRow.min_quantity, stepQuantity: configRow.step_quantity
        };
        const checked = CustomQuantity.validateCustomQuantity(config, { qty: item.qty, unit: item.customUnit });
        if (!checked.ok || checked.quantity !== item.qty || checked.unitPricePence !== CustomQuantity.parsePence(item.unitPrice)) {
          await client.query("ROLLBACK");
          return checked.reason === "insufficient_stock" ? { unavailableProduct: product.name } : { priceChanged: item.name };
        }
        const prior = customTotals.get(Number(item.productId)) || 0;
        const total = prior + checked.quantityScaled;
        const stock = CustomQuantity.parseQuantity(config.stockQuantity);
        if (!Number.isSafeInteger(total) || total > stock) {
          await client.query("ROLLBACK");
          return { unavailableProduct: product.name };
        }
        customTotals.set(Number(item.productId), total);
      } else if (item.variationId) {
        const variationResult = await client.query(
          `SELECT id,size_name,price,stock_quantity,available FROM product_variations WHERE id=$1 AND product_id=$2 FOR UPDATE`,
          [item.variationId, item.productId]
        );
        const variation = variationResult.rows[0];
        if (!variation || variation.available === false || Number(variation.stock_quantity) < item.qty) {
          await client.query("ROLLBACK");
          return { unavailableProduct: `${item.size || variation?.size_name || "Selected size"} of ${product.name}` };
        }
        if (Number(variation.price) !== Number(item.price)) {
          await client.query("ROLLBACK");
          return { priceChanged: item.name };
        }
        const deduction = await client.query(
          `UPDATE product_variations SET stock_quantity=stock_quantity-$1 WHERE id=$2 AND product_id=$3 AND stock_quantity >= $1 RETURNING id`,
          [item.qty, item.variationId, item.productId]
        );
        if (!deduction.rowCount) {
          await client.query("ROLLBACK");
          return { unavailableProduct: `${item.size || variation.size_name} of ${product.name}` };
        }
      } else if (Number(product.price) !== Number(item.price)) {
        await client.query("ROLLBACK");
        return { priceChanged: item.name };
      }
    }
    for (const [productId, quantityScaled] of customTotals) {
      const quantity = CustomQuantity.formatQuantity(quantityScaled);
      const deduction = await client.query(`UPDATE product_custom_quantities SET stock_quantity=stock_quantity-$1::numeric,updated_at=NOW() WHERE product_id=$2 AND enabled=TRUE AND stock_quantity >= $1::numeric RETURNING product_id`, [quantity, productId]);
      if (!deduction.rowCount) {
        await client.query("ROLLBACK");
        return { unavailableProduct: byId.get(productId)?.name || "Custom quantity item" };
      }
    }
    await insertOrder(order, client);
    if (order.newsletterCouponCode) {
      await client.query("UPDATE newsletter_subscribers SET coupon_redeemed_order_id=$1,updated_at=NOW() WHERE first_order_coupon_code=$2", [order.id, order.newsletterCouponCode]);
    }
    await client.query("COMMIT");
    return { unavailableProduct: null, couponError: null };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// Atomically "claims" the right to send a one-off order email — the UPDATE
// only succeeds (and returns a row) the first time, so concurrent callers
// (the Stripe webhook and the client-side confirm fallback can both fire
// for the same payment) never send the same email twice.
const EMAIL_CLAIM_COLUMNS = new Set(["placed_email_sent", "payment_email_sent"]);
async function claimOrderEmail(orderId, column) {
  if (!EMAIL_CLAIM_COLUMNS.has(column)) throw new Error(`Unknown email-claim column: ${column}`);
  const result = await db.query(
    `UPDATE orders SET ${column} = true WHERE id = $1 AND ${column} = false RETURNING id`,
    [orderId]
  );
  return result.rows.length > 0;
}

// Fire-and-forget: an email failure must never affect the order itself,
// which is always already saved by the time these run.
async function sendOrderPlacedEmailOnce(order) {
  try {
    if (!(await claimOrderEmail(order.id, "placed_email_sent"))) return;
    const result = await email.sendOrderPlacedEmail(order);
    if (!result.delivered && result.error) {
      console.error(`[email] order-placed email failed for order ${order.id}:`, result.error);
    }
  } catch (error) {
    console.error(`[email] order-placed email failed for order ${order.id}:`, error.message);
  }
}

async function sendPaymentConfirmedEmailOnce(order) {
  try {
    if (!(await claimOrderEmail(order.id, "payment_email_sent"))) return;
    const result = await email.sendPaymentConfirmedEmail(order);
    if (!result.delivered && result.error) {
      console.error(`[email] payment-confirmed email failed for order ${order.id}:`, result.error);
    }
  } catch (error) {
    console.error(`[email] payment-confirmed email failed for order ${order.id}:`, error.message);
  }
}

async function sendOrderStatusEmail(order) {
  try {
    const result = await email.sendOrderStatusEmail(order);
    if (!result.delivered && result.error) {
      console.error(`[email] order-status email failed for order ${order.id}:`, result.error);
    }
  } catch (error) {
    console.error(`[email] order-status email failed for order ${order.id}:`, error.message);
  }
}

async function getOrderById(id) {
  const result = await db.query(`SELECT * FROM orders WHERE id = $1 LIMIT 1`, [id]);
  return result.rows.length ? rowToOrder(result.rows[0]) : null;
}

async function getOrdersByUser(userId) {
  const result = await db.query(`SELECT * FROM orders WHERE user_id = $1 ORDER BY created_at DESC`, [userId]);
  return result.rows.map(rowToOrder);
}

async function getAllOrders() {
  const result = await db.query(`SELECT * FROM orders ORDER BY created_at DESC`);
  return result.rows.map(rowToOrder);
}

// Used after order creation to persist points deduction that happened in
// the same request (points-only orders confirm immediately).
async function markOrderPointsDeducted(id) {
  await db.query(`UPDATE orders SET points_deducted = true WHERE id = $1`, [id]);
}

// Completes a card order once Stripe has verifiably taken the payment: moves it
// out of "awaiting_payment", deducts any points used as part payment, records
// the confirmation, and sends the customer/admin notices. These are exactly the
// steps the Stripe webhook has always performed; they live here so the admin
// delivery check can finish an order whose webhook never arrived. The caller
// must have verified payment with Stripe first. Safe to repeat (see below).
async function finalizeVerifiedCardPayment(order, stripeSessionId, source) {
  order.status = "pending";

  // Deduct points if used
  if (order.pointsUsed > 0 && !order.pointsDeducted) {
    const account = await rewards.getOrCreateAccount(order.userId);
    if (account.pointsBalance >= order.pointsUsed) {
      const tx = await rewards.awardPoints({
        userId: order.userId,
        type: "payment",
        points: -order.pointsUsed,
        reason: `Used as payment for order ${order.id.slice(0, 8)}`,
        orderId: order.id,
        refId: `payment:${order.id}`
      });
      if (tx && !tx.error) order.pointsDeducted = true;
    } else {
      // No points_issue column exists on the real orders table —
      // this can't be persisted the way the old JSON version did.
      // Logged here for manual admin follow-up instead.
      console.warn(`[orders] Order ${order.id}: insufficient points balance at payment confirmation`);
    }
  }

  await updateOrderAfterPaymentConfirmation(order.id, {
    status: order.status,
    pointsDeducted: order.pointsDeducted
  });
  await orderPayments.recordConfirmation(order.id, source, stripeSessionId);
  notifyNewOrder(order);
  sendPaymentConfirmedEmailOnce(order);
  orderSms.notify(order, "payment_confirmed"); // payment verified with Stripe by the caller
}

// Used by the Stripe webhook and the client-side confirm fallback — both
// possibly racing for the same order, and each may be working from an order it
// read before the other finished. So this can only move things forward:
//  - status changes only while the order is still "awaiting_payment" (a late
//    caller can no longer roll back a status an admin has set since, or revive
//    a cancelled order), and
//  - points_deducted can be switched on but never back off (the loser of the
//    race sees the points ledger already holding the deduction and used to
//    write "false" over the winner's "true").
// Safe to call any number of times.
async function updateOrderAfterPaymentConfirmation(id, { status, pointsDeducted }) {
  await db.query(
    `UPDATE orders
        SET status = CASE WHEN status = 'awaiting_payment' THEN $1 ELSE status END,
            points_deducted = (points_deducted OR $2)
      WHERE id = $3`,
    [status, !!pointsDeducted, id]
  );
}

async function setOrderStatus(id, status) {
  await db.query(`UPDATE orders SET status = $1 WHERE id = $2`, [status, id]);
}

async function cancelOrderAndRestockVariations(id) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    let variationsRestocked = false;
    let customQuantityRestocked = false;
    const result = await client.query(`SELECT status,items FROM orders WHERE id=$1 FOR UPDATE`, [id]);
    if (!result.rows.length) { await client.query("ROLLBACK"); return false; }
    if (result.rows[0].status !== "cancelled") {
      const items = Array.isArray(result.rows[0].items) ? result.rows[0].items : [];
      await client.query(`UPDATE orders SET status='cancelled' WHERE id=$1`, [id]);
      for (const item of items) {
        if (item.customQuantity === true) {
          const quantity = CustomQuantity.parseQuantity(item.qty);
          if (quantity === null || quantity <= 0) throw new Error(`Invalid custom quantity snapshot for order ${id}`);
          const restored = await client.query(`UPDATE product_custom_quantities SET stock_quantity=stock_quantity+$1::numeric,updated_at=NOW() WHERE product_id=$2 RETURNING product_id`, [CustomQuantity.formatQuantity(quantity), item.productId]);
          if (!restored.rowCount) throw new Error(`Custom quantity inventory is missing for product ${item.productId}`);
          customQuantityRestocked = true;
          continue;
        }
        if (!item.variationId) continue;
        variationsRestocked = true;
        await client.query(
          `UPDATE product_variations SET stock_quantity=stock_quantity+$1 WHERE id=$2 AND product_id=$3`,
          [Math.max(1, Number(item.qty)||1), item.variationId, item.productId]
        );
      }
    }
    await client.query("COMMIT");
    if (variationsRestocked) broadcastCatalogueUpdate({ type: "variation-stock-updated" });
    if (customQuantityRestocked) broadcastCatalogueUpdate({ type: "custom-quantity-stock-updated" });
    return true;
  } catch (error) {
    await client.query("ROLLBACK").catch(()=>{});
    throw error;
  } finally { client.release(); }
}

// ---------- catalogue storage (Postgres — matches the verified
// migrate-products.js schema: categories.id/products.id are the primary
// keys, brands is jsonb, price/old_price are numeric) ----------
function rowToCategory(row) {
  return { id: row.id, name: row.name, icon: row.icon || "", image: row.image || "" };
}
function rowToProduct(row) {
  const out = {
    id: row.id,
    name: row.name,
    cat: row.category,
    price: Number(row.price),
    icon: row.icon || "",
    tag: row.tag || "",
    image: row.image || "",
    description: row.description || "",
    brands: Array.isArray(row.brands) ? row.brands : [],
    // The JSONB column is retained as a read-only compatibility fallback.
    // A non-empty product_variations result replaces this value below.
    variations: normalizeJsonbVariations(row.variations, row.name),
    available: row.available !== false
  };
  if (row.old_price !== null && row.old_price !== undefined) out.old = Number(row.old_price);
  return out;
}

function normalizeJsonbVariations(value, productName = "product") {
  if (!Array.isArray(value)) return [];
  return value.map((variation, index) => {
    const label = String(variation?.label ?? variation?.size ?? "").trim();
    const price = Number(variation?.price);
    const stock = Number(variation?.stock);
    const enabled = variation?.enabled !== false && variation?.available !== false;
    return {
      ...variation,
      id: String(variation?.id ?? `jsonb-${index + 1}`),
      label,
      size: label,
      price: Number.isFinite(price) ? price : 0,
      stock: Number.isSafeInteger(stock) && stock >= 0 ? stock : 0,
      sku: String(variation?.sku || ""),
      enabled,
      available: enabled && variation?.available !== false && stock > 0,
      source: "jsonb"
    };
  }).filter(v => v.label && Number.isFinite(v.price));
}

function rowToVariation(row) {
  return {
    id: Number(row.id),
    label: row.size_name,
    size: row.size_name,
    price: Number(row.price),
    stock: Number(row.stock_quantity),
    sku: row.sku || "",
    enabled: row.enabled !== false,
    available: row.available !== false && Number(row.stock_quantity) > 0,
    source: "table"
  };
}

function rowToCustomQuantity(row) {
  if (!row) return null;
  return {
    enabled: row.enabled === true,
    unit: row.unit,
    unitPrice: Number(row.unit_price),
    stockQuantity: Number(row.stock_quantity),
    minQuantity: Number(row.min_quantity),
    stepQuantity: Number(row.step_quantity),
    // Retain legacy unit text as stored, but mark unsupported configurations
    // unavailable until an admin explicitly corrects them.
    available: row.enabled === true && Number(row.stock_quantity) > 0 && CustomQuantity.isSupportedUnit(row.unit)
  };
}

let productVariationSchemaPromise = null;
function ensureProductVariationsSchema() {
  if (!productVariationSchemaPromise) productVariationSchemaPromise = db.query(`CREATE TABLE IF NOT EXISTS product_variations (
    id BIGSERIAL PRIMARY KEY,
    product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    size_name TEXT NOT NULL CHECK (length(trim(size_name)) BETWEEN 1 AND 80),
    price NUMERIC(10,2) NOT NULL CHECK (price >= 0),
    stock_quantity INTEGER NOT NULL DEFAULT 0 CHECK (stock_quantity >= 0),
    available BOOLEAN NOT NULL DEFAULT TRUE,
    UNIQUE (product_id, size_name)
  )`).catch(error => { productVariationSchemaPromise = null; throw error; });
  return productVariationSchemaPromise;
}

async function getCatalogue() {
  await ensureProductVariationsSchema();
  const [catResult, prodResult, variationResult, customResult] = await Promise.all([
    db.query(`SELECT * FROM categories ORDER BY name`),
    db.query(`SELECT * FROM products ORDER BY id`),
    db.query(`SELECT * FROM product_variations ORDER BY product_id, id`),
    db.query(`SELECT product_id,enabled,unit,unit_price,stock_quantity,min_quantity,step_quantity FROM product_custom_quantities ORDER BY product_id`)
  ]);
  const variations = new Map();
  for (const row of variationResult.rows) {
    const key = Number(row.product_id);
    if (!variations.has(key)) variations.set(key, []);
    variations.get(key).push(rowToVariation(row));
  }
  const customQuantities = new Map(customResult.rows.map(row => [Number(row.product_id), rowToCustomQuantity(row)]));
  return {
    categories: catResult.rows.map(rowToCategory),
    products: prodResult.rows.map(row => {
      const tableVariations = variations.get(Number(row.id)) || [];
      return { ...rowToProduct(row), variations: tableVariations.length ? tableVariations : normalizeJsonbVariations(row.variations, row.name), customQuantity: customQuantities.get(Number(row.id)) || null };
    })
  };
}

async function getProducts() {
  await ensureProductVariationsSchema();
  const [result, variationResult, customResult] = await Promise.all([
    db.query(`SELECT * FROM products`),
    db.query(`SELECT * FROM product_variations ORDER BY product_id, id`),
    db.query(`SELECT product_id,enabled,unit,unit_price,stock_quantity,min_quantity,step_quantity FROM product_custom_quantities ORDER BY product_id`)
  ]);
  const variations = new Map();
  for (const row of variationResult.rows) {
    const key = Number(row.product_id);
    if (!variations.has(key)) variations.set(key, []);
    variations.get(key).push(rowToVariation(row));
  }
  const customQuantities = new Map(customResult.rows.map(row => [Number(row.product_id), rowToCustomQuantity(row)]));
  return result.rows.map(row => {
    const tableVariations = variations.get(Number(row.id)) || [];
    return { ...rowToProduct(row), variations: tableVariations.length ? tableVariations : normalizeJsonbVariations(row.variations, row.name), customQuantity: customQuantities.get(Number(row.id)) || null };
  });
}

// The admin publishes categories and products together. Product publishing is
// deliberately an upsert: an omitted product is not a deletion request.
// Wrapped in a transaction so a save cannot leave the catalogue half written.
async function replaceCatalogue(data) {
  await ensureProductVariationsSchema();
  const client = await db.connect();
  try {
    await client.query("BEGIN");

    const categoryIds = data.categories.map(c => c.id);
    if (categoryIds.length) {
      await client.query(`DELETE FROM categories WHERE id != ALL($1::text[])`, [categoryIds]);
    } else {
      await client.query(`DELETE FROM categories`);
    }
    // Catalogue publishing is an upsert operation. Missing IDs are not
    // deletion instructions; product removal must use an explicit action.

    for (const c of data.categories) {
      await client.query(
        `INSERT INTO categories (id, name, icon, image) VALUES ($1,$2,$3,$4)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, icon = EXCLUDED.icon, image = EXCLUDED.image`,
        [c.id, c.name || "", c.icon || "", c.image || ""]
      );
    }
    for (const p of data.products) {
      await client.query(
        `INSERT INTO products (id, name, category, price, old_price, icon, tag, image, description, brands, available)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name, category = EXCLUDED.category, price = EXCLUDED.price,
           old_price = EXCLUDED.old_price, icon = EXCLUDED.icon, tag = EXCLUDED.tag,
           image = EXCLUDED.image, description = EXCLUDED.description, brands = EXCLUDED.brands,
           available = CASE WHEN $12 THEN EXCLUDED.available ELSE products.available END`,
        [
          p.id, p.name || "", p.cat || "", p.price ?? 0, p.old ?? null,
          p.icon || "", p.tag || "", p.image || "", p.description || "",
          JSON.stringify(p.brands || []), p.available !== false, Object.prototype.hasOwnProperty.call(p, "available")
        ]
      );
      // Variation rows are touched only for an explicit variation-editor
      // submission. JSONB fallback payloads and ordinary product edits never
      // copy or erase inventory rows.
      if (p.variationsEdited === true && Array.isArray(p.variations)) {
        await client.query(`SELECT id FROM product_variations WHERE product_id=$1 ORDER BY id FOR UPDATE`, [p.id]);
        const retainedIds = p.variations.map(v => Number(v.id)).filter(Number.isSafeInteger);
        if (retainedIds.length) {
          await client.query(`DELETE FROM product_variations WHERE product_id=$1 AND id != ALL($2::bigint[])`, [p.id, retainedIds]);
        } else {
          await client.query(`DELETE FROM product_variations WHERE product_id=$1`, [p.id]);
        }
        for (const variation of p.variations) {
          const id = Number(variation.id);
          const hasTableId = Number.isSafeInteger(id) && id > 0 && variation.source === "table";
          if (hasTableId) {
            await client.query(
              `UPDATE product_variations SET size_name=$1,price=$2,stock_quantity=$3,available=$4 WHERE id=$5 AND product_id=$6`,
              [variation.size.trim(), variation.price, variation.stock, variation.available !== false, id, p.id]
            );
          } else if (variation.source !== "jsonb") {
            await client.query(
              `INSERT INTO product_variations (product_id,size_name,price,stock_quantity,available) VALUES ($1,$2,$3,$4,$5)`,
              [p.id, variation.size.trim(), variation.price, variation.stock, variation.available !== false]
            );
          }
        }
      }
      if (p.customQuantityEdited === true) {
        const custom = p.customQuantity;
        await client.query(`INSERT INTO product_custom_quantities
          (product_id,enabled,unit,unit_price,stock_quantity,min_quantity,step_quantity,updated_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
          ON CONFLICT (product_id) DO UPDATE SET enabled=EXCLUDED.enabled,unit=EXCLUDED.unit,
            unit_price=EXCLUDED.unit_price,stock_quantity=EXCLUDED.stock_quantity,
            min_quantity=EXCLUDED.min_quantity,step_quantity=EXCLUDED.step_quantity,updated_at=NOW()`,
        [p.id, custom.enabled, custom.unit, custom.unitPrice, custom.stockQuantity, custom.minQuantity, custom.stepQuantity]);
      }
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}


// ==================== CATALOGUE ====================

app.get("/api/products", async (req, res) => {
  try { res.json(await getCatalogue()); }
  catch (e) { console.error("[catalogue] Failed to load:", e.message); res.status(500).json({ error: "Could not read catalogue" }); }
});

function validateCatalogue(data) {
  if (!data || typeof data !== "object") return "Payload must be an object";
  if (!Array.isArray(data.categories)) return "Missing categories array";
  if (!Array.isArray(data.products)) return "Missing products array";
  // image is a path/URL string that the storefront puts straight into an <img src="…">.
  const badImage = v => v !== undefined && v !== null && v !== "" &&
    (typeof v !== "string" || v.length > 500 || /["<>`]/.test(v) || /^\s*(javascript|data|vbscript):/i.test(v));
  for (const c of data.categories) {
    if (!c.id || !c.name) return "Every category needs an id and a name";
    if (badImage(c.image)) return `Invalid image on category "${c.name}"`;
  }
  const variationIds = new Set();
  for (const p of data.products) {
    if (!p.id || !p.name || !p.cat) return "Every product needs an id, name, and category";
    if (badImage(p.image)) return `Invalid image on "${p.name}"`;
    if (typeof p.price !== "number" || p.price < 0) return `Invalid price on "${p.name}"`;
    if (p.available !== undefined && typeof p.available !== "boolean") return `Invalid availability on "${p.name}"`;
    if (p.variationsEdited !== undefined && typeof p.variationsEdited !== "boolean") return `Invalid variation edit flag on "${p.name}"`;
    if (p.customQuantityEdited !== undefined && typeof p.customQuantityEdited !== "boolean") return `Invalid custom quantity edit flag on "${p.name}"`;
    if (p.customQuantityEdited === true) {
      const c = p.customQuantity;
      if (!c || typeof c !== "object" || typeof c.enabled !== "boolean") return `Invalid custom quantity configuration on "${p.name}"`;
      if (!CustomQuantity.isSupportedUnit(c.unit)) return `Unsupported custom quantity unit on "${p.name}"`;
      if (CustomQuantity.parsePence(c.unitPrice) === null || CustomQuantity.parsePence(c.unitPrice) <= 0) return `Invalid custom quantity unit price on "${p.name}"`;
      const stock = CustomQuantity.parseQuantity(c.stockQuantity), min = CustomQuantity.parseQuantity(c.minQuantity), step = CustomQuantity.parseQuantity(c.stepQuantity);
      if (stock === null || stock < 0 || min === null || min <= 0 || step === null || step <= 0) return `Invalid custom quantity stock, minimum, or step on "${p.name}"`;
    }
    if (p.variations !== undefined) {
      if (!Array.isArray(p.variations)) return `Invalid sizes on "${p.name}"`;
      const names = new Set();
      for (const v of p.variations) {
        const size = typeof v.size === "string" ? v.size.trim() : "";
        const price = Number(v.price), stock = Number(v.stock);
        if (!size || size.length > 80 || names.has(size.toLowerCase())) return `Each size on "${p.name}" needs a unique name`;
        if (!Number.isFinite(price) || price < 0 || Math.round(price * 100) !== price * 100) return `Invalid price for size "${size}" on "${p.name}"`;
        if (!Number.isSafeInteger(stock) || stock < 0 || stock > 2147483647) return `Invalid stock for size "${size}" on "${p.name}"`;
        if (v.available !== undefined && typeof v.available !== "boolean") return `Invalid availability for size "${size}" on "${p.name}"`;
        if (v.id !== undefined && v.id !== null && v.id !== "") {
          if (v.source === "jsonb") {
            names.add(size.toLowerCase());
            continue;
          }
          const id = Number(v.id);
          if (!Number.isSafeInteger(id) || id < 1 || variationIds.has(id)) return `Invalid size record on "${p.name}"`;
          variationIds.add(id);
        }
        names.add(size.toLowerCase());
      }
    }
  }
  return null;
}

// Admin: upload one product/category photo from the device. Returns the URL to
// save in the product's existing "image" field. Nothing is ever deleted here:
// replacing or removing a photo in the dashboard only changes the URL on the
// product, and the previous image stays stored.
const productImageRateLimit = makeRateLimiter({ windowMs: 10 * 60 * 1000, max: 60 });
app.post("/api/admin/product-images", requireAdmin, productImageRateLimit, (req, res) => {
  productImages.upload(req, res, async (err) => {
    if (err) return res.status(400).json({ error: productImages.uploadErrorMessage(err) });
    try {
      // ?kind=category for category photos; everything else is a product photo.
      const kind = req.query.kind === "category" ? "category" : "product";
      const result = await productImages.save(req.file, kind);
      if (result.error) return res.status(result.status || 400).json({ error: result.error });
      res.status(201).json({ url: result.url });
    } catch (e) {
      console.error("[product-images] Failed to save upload:", e.message);
      res.status(500).json({ error: "Could not save the image — please try again" });
    }
  });
});

// Admin: upload one newsletter promotional image from the device. Same multer
// parsing, real-bytes check and Cloudinary service as product photos (see
// product-images.js / image-store.js); it only differs in the Cloudinary folder.
// Returns the secure https URL to store in the campaign's existing banner_url.
const newsletterImageRateLimit = makeRateLimiter({ windowMs: 10 * 60 * 1000, max: 30 });
app.post("/api/admin/newsletter/images", requireAdmin, newsletterImageRateLimit, (req, res) => {
  productImages.upload(req, res, async (err) => {
    if (err) return res.status(400).json({ error: productImages.uploadErrorMessage(err) });
    try {
      const result = await productImages.save(req.file, "newsletter");
      if (result.error) return res.status(result.status || 400).json({ error: result.error });
      res.status(201).json({ url: result.url });
    } catch (e) {
      console.error("[newsletter] Failed to save promotional image:", e.message);
      res.status(500).json({ error: "Could not save the image — please try again" });
    }
  });
});

app.put("/api/products", requireAdmin, async (req, res) => {
  const err = validateCatalogue(req.body);
  if (err) return res.status(400).json({ error: err });
  try {
    await replaceCatalogue(req.body);
    broadcastCatalogueUpdate({ type: "catalogue-updated" });
    res.json({ ok: true, categories: req.body.categories.length, products: req.body.products.length });
  } catch (e) { console.error("[catalogue] Failed to save:", e.message); res.status(500).json({ error: "Could not save catalogue" }); }
});

// Product deletion is an explicit, single-record action. Catalogue publish
// never deletes omitted IDs. Products referenced by historical orders or
// Fast Picks are retained so snapshots and curated lists remain valid.
app.delete("/api/admin/products/:id", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const confirmName = typeof req.body?.confirmName === "string" ? req.body.confirmName.trim() : "";
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Invalid product id" });
  if (!confirmName) return res.status(400).json({ error: "Confirm the product name to delete it" });
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const product = await client.query(`SELECT id,name FROM products WHERE id=$1 FOR UPDATE`, [id]);
    if (!product.rows[0]) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Product not found" }); }
    if (product.rows[0].name !== confirmName) { await client.query("ROLLBACK"); return res.status(409).json({ error: "Product name changed. Refresh the catalogue and try again." }); }
    const inOrders = await client.query(
      `SELECT 1 FROM orders o CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(o.items)='array' THEN o.items ELSE '[]'::jsonb END) item WHERE item->>'productId'=$1 LIMIT 1`,
      [String(id)]
    );
    if (inOrders.rows.length) { await client.query("ROLLBACK"); return res.status(409).json({ error: "This product is referenced by an order and is protected from deletion." }); }
    const fpTable = await client.query(`SELECT to_regclass('public.fast_picks') AS name`);
    if (fpTable.rows[0]?.name) {
      const picked = await client.query(`SELECT 1 FROM fast_picks WHERE product_id=$1 LIMIT 1`, [id]);
      if (picked.rows.length) { await client.query("ROLLBACK"); return res.status(409).json({ error: "Remove this product from Fast Picks before deleting it." }); }
    }
    const removed = await client.query(`DELETE FROM products WHERE id=$1 RETURNING id`, [id]);
    await client.query("COMMIT");
    broadcastCatalogueUpdate({ type: "catalogue-updated" });
    res.json({ ok: removed.rowCount === 1, id });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("[catalogue] Product deletion failed:", error.message);
    res.status(500).json({ error: "Could not delete product" });
  } finally { client.release(); }
});

const productAvailabilityClients = new Set();
function broadcastCatalogueUpdate(payload) {
  const message = `event: catalogue-updated\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of productAvailabilityClients) {
    try { client.write(message); } catch (_) { productAvailabilityClients.delete(client); }
  }
}
// Same push channel, any event name — used by Fast Picks so open storefronts update at once.
function broadcastEvent(name, payload) {
  const message = `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of productAvailabilityClients) {
    try { client.write(message); } catch (_) { productAvailabilityClients.delete(client); }
  }
}
app.get("/api/products/availability-stream", (req, res) => {
  res.writeHead(200, { "Content-Type":"text/event-stream", "Cache-Control":"no-cache", "Connection":"keep-alive", "X-Accel-Buffering":"no" });
  res.write("event: connected\ndata: {}\n\n");
  productAvailabilityClients.add(res);
  const heartbeat = setInterval(() => { try { res.write(":heartbeat\n\n"); } catch (_) {} }, 25000);
  req.on("close", () => { clearInterval(heartbeat); productAvailabilityClients.delete(res); });
});

app.patch("/api/admin/products/:id/availability", requireAdmin, async (req, res) => {
  if (typeof req.body?.available !== "boolean") return res.status(400).json({ error: "Choose Available or Sold Out" });
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: "Invalid product" });
  try {
    const result = await db.query(`UPDATE products SET available = $1 WHERE id = $2 RETURNING id, available`, [req.body.available, id]);
    if (!result.rows.length) return res.status(404).json({ error: "Product not found" });
    broadcastCatalogueUpdate({ type: "availability-updated", id, available: req.body.available });
    res.json({ ok:true, id, available:result.rows[0].available !== false });
  } catch (error) {
    console.error("[catalogue] Availability update failed:", error.message);
    res.status(500).json({ error: "Could not update product availability" });
  }
});

// ---------- Today's Fast Picks ----------
// GET /api/fast-picks (public, live picks only) and /api/admin/fast-picks* (admin session).
fastPicks.mount(app, { requireAdmin });

// ---------- AI shopping assistant ----------
// Read-only over the catalogue above; it never writes to the database and the
// storefront's client-side basket stays the only cart. See ai-assistant/index.js.
const aiAssistant = require("./ai-assistant")({ getCatalogue });
app.use("/api/ai-assistant", aiAssistant.router());

app.post("/api/admin/verify", requireAdmin, (req, res) => res.json({ ok: true }));

// ---------- Admin authentication ----------
// A generic response used by every one of these endpoints whenever the
// submitted email doesn't match ADMIN_EMAIL, or a lookup/DB error occurs —
// so the response is never a way to probe whether info@myshopswift.co.uk
// is "the" admin email, or the current internal setup/reset state.
const ADMIN_GENERIC_AUTH_ERROR = "Incorrect email or password";
const ADMIN_GENERIC_REQUEST_MESSAGE = "If this is the authorized admin account, a temporary password has been sent to it.";

function isAuthorizedAdminEmail(email) {
  return !!ADMIN_EMAIL && typeof email === "string" && email.trim().toLowerCase() === ADMIN_EMAIL.toLowerCase();
}

app.post("/api/admin/login", adminRateLimit, async (req, res) => {
  const { email: rawEmail, password } = req.body || {};
  if (!rawEmail || !password) {
    return res.status(400).json({ error: ADMIN_GENERIC_AUTH_ERROR });
  }
  if (!isAuthorizedAdminEmail(rawEmail)) {
    return res.status(401).json({ error: ADMIN_GENERIC_AUTH_ERROR });
  }

  try {
    const admin = await getAdminAuth();
    if (!admin.password_hash) {
      // No permanent password set yet — same generic error rather than a
      // distinct "no password set" message, so this endpoint can't be used
      // to probe setup state. The admin's own "Generate password" link on
      // the login screen is how first-time setup is actually discovered.
      return res.status(401).json({ error: ADMIN_GENERIC_AUTH_ERROR });
    }

    const validPassword = await bcrypt.compare(password, admin.password_hash);
    if (!validPassword) {
      return res.status(401).json({ error: ADMIN_GENERIC_AUTH_ERROR });
    }

    const adminPhone = smsLib.normalisePhone(process.env.ADMIN_PHONE || "");
    const smsConfig = smsLib.loadConfig(process.env);
    if (!adminPhone || !smsConfig.configured) return res.status(503).json({ error: "Admin phone verification is not configured" });
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
    const challenge = crypto.randomBytes(32).toString("hex");
    await db.query(`INSERT INTO admin_otp_challenges (id, challenge_hash, otp_hash, expires_at, attempts, last_sent_at)
      VALUES (1, $1, $2, NOW() + INTERVAL '5 minutes', 0, NOW()) ON CONFLICT (id) DO UPDATE SET
      challenge_hash=EXCLUDED.challenge_hash, otp_hash=EXCLUDED.otp_hash, expires_at=EXCLUDED.expires_at,
      attempts=0, resends=0, last_sent_at=NOW()`, [hashAdminToken(challenge), hashAdminToken(code)]);
    const sent = await smsLib.sendSms({ to: adminPhone, body: `MyShopSwift admin verification code: ${code}. It expires in 5 minutes.`, config: smsConfig });
    if (!sent.ok) { await db.query(`DELETE FROM admin_otp_challenges WHERE id=1`); return res.status(503).json({ error: "Could not send the verification code" }); }
    res.json({ requiresOtp: true, challenge, phoneHint: `••••${adminPhone.slice(-4)}`, resendAfter: 60 });
  } catch (error) {
    console.error("[admin-auth] Login failed:", error.message);
    res.status(500).json({ error: "Could not log in — please try again" });
  }
});

app.post("/api/admin/otp/verify", adminRateLimit, async (req, res) => {
  const { challenge, code } = req.body || {};
  if (typeof challenge !== "string" || typeof code !== "string" || !/^\d{6}$/.test(code)) return res.status(400).json({ error: "Enter the 6-digit code" });
  try {
    const row=(await db.query(`SELECT * FROM admin_otp_challenges WHERE id=1 AND challenge_hash=$1 AND expires_at>NOW()`,[hashAdminToken(challenge)])).rows[0];
    if(!row || row.attempts>=5) return res.status(401).json({error:"Code expired or unavailable. Sign in again."});
    if(row.otp_hash!==hashAdminToken(code)){ await db.query(`UPDATE admin_otp_challenges SET attempts=attempts+1 WHERE id=1`); return res.status(401).json({error:"Incorrect verification code"}); }
    const consumed=await db.query(`DELETE FROM admin_otp_challenges WHERE id=1 AND otp_hash=$1 RETURNING id`,[hashAdminToken(code)]);
    if(!consumed.rows.length) return res.status(401).json({error:"Code already used"});
    const token=await createAdminSession(); setAdminSessionCookie(res,token); res.json({ok:true});
  } catch(error){ console.error("[admin-auth] OTP verification failed:",error.message); res.status(500).json({error:"Could not verify the code"}); }
});
app.post("/api/admin/otp/resend", adminRateLimit, async (req,res)=>{
  const {challenge}=req.body||{}; if(typeof challenge!=="string") return res.status(400).json({error:"Sign in again"});
  try {
    const row=(await db.query(`SELECT * FROM admin_otp_challenges WHERE id=1 AND challenge_hash=$1 AND expires_at>NOW() AND last_sent_at<NOW()-INTERVAL '60 seconds' AND resends<3`,[hashAdminToken(challenge)])).rows[0];
    if(!row) return res.status(429).json({error:"Please wait before requesting another code"});
    const phone=smsLib.normalisePhone(process.env.ADMIN_PHONE||""); const code=String(crypto.randomInt(0,1000000)).padStart(6,"0");
    const sent=await smsLib.sendSms({to:phone,body:`MyShopSwift admin verification code: ${code}. It expires in 5 minutes.`,config:smsLib.loadConfig(process.env)});
    if(!sent.ok) return res.status(503).json({error:"Could not send a new code"});
    await db.query(`UPDATE admin_otp_challenges SET otp_hash=$1,attempts=0,resends=resends+1,expires_at=NOW()+INTERVAL '5 minutes',last_sent_at=NOW() WHERE id=1`,[hashAdminToken(code)]); res.json({ok:true,resendAfter:60});
  } catch(error){console.error("[admin-auth] OTP resend failed:",error.message);res.status(500).json({error:"Could not send a new code"});}
});
app.post("/api/admin/logout", async (req, res) => {
  const token = req.cookies.admin_session;
  if (token) {
    try {
      await db.query(`DELETE FROM admin_sessions WHERE token = $1`, [token]);
    } catch (error) {
      console.error("[admin-auth] Failed to delete admin session on logout:", error.message);
    }
  }
  res.clearCookie("admin_session");
  res.json({ ok: true });
});

// Issues a fresh single-use, short-lived temporary password and emails it
// to ADMIN_EMAIL. Shared by both "first-time setup" and "forgot password" —
// the only difference between those two entry points is which button the
// admin clicked; the credential lifecycle is identical, and both funnel
// into the same /api/admin/complete-setup below.
async function issueAdminTempCredential() {
  const tempPassword = crypto.randomBytes(ADMIN_TEMP_CRED_BYTES).toString("hex");
  const tempHash = hashAdminToken(tempPassword);
  const expiresAt = new Date(Date.now() + ADMIN_TEMP_CRED_TTL_MS);

  await db.query(
    `UPDATE admin_auth
     SET temp_hash = $1, temp_expires_at = $2, temp_used = false, updated_at = NOW()
     WHERE id = 1`,
    [tempHash, expiresAt]
  );

  await email.sendMail({
    to: ADMIN_EMAIL,
    subject: "Your MyShopSwift admin temporary password",
    text: `Temporary admin password: ${tempPassword}\n\nThis expires in 20 minutes and can only be used once, to set a new permanent password. If you didn't request this, you can ignore this email — your existing password (if any) still works.\n\n— MyShopSwift`,
    html: `
      <p>Temporary admin password:</p>
      <p style="font-family:monospace;font-size:18px;background:#EBF0F8;padding:10px 14px;display:inline-block;">${tempPassword}</p>
      <p style="font-size:13px;color:#666;">This expires in 20 minutes and can only be used once, to set a new permanent password. If you didn't request this, you can ignore this email — your existing password (if any) still works.</p>
      <p>— MyShopSwift</p>
    `
  });
}

// First-time setup: only issues a credential when no permanent password
// exists yet. Always responds with the same generic message either way.
app.post("/api/admin/generate-password", adminRateLimit, async (req, res) => {
  const { email: rawEmail } = req.body || {};

  if (isAuthorizedAdminEmail(rawEmail)) {
    try {
      const admin = await getAdminAuth();
      if (!admin.password_hash) {
        await issueAdminTempCredential();
      }
    } catch (error) {
      console.error("[admin-auth] generate-password failed:", error.message);
      // Fall through to the same generic response below.
    }
  }

  res.json({ message: ADMIN_GENERIC_REQUEST_MESSAGE });
});

// Forgot password: only issues a credential when a permanent password
// already exists (first-time setup uses generate-password above instead).
// Always responds with the same generic message either way.
app.post("/api/admin/forgot-password", adminRateLimit, async (req, res) => {
  const { email: rawEmail } = req.body || {};

  if (isAuthorizedAdminEmail(rawEmail)) {
    try {
      const admin = await getAdminAuth();
      if (admin.password_hash) {
        await issueAdminTempCredential();
      }
    } catch (error) {
      console.error("[admin-auth] forgot-password failed:", error.message);
      // Fall through to the same generic response below.
    }
  }

  res.json({ message: ADMIN_GENERIC_REQUEST_MESSAGE });
});

// Completes either flow above: verifies the temporary password against the
// stored hash (unexpired, unused), then sets the new permanent password.
// Never auto-logs the admin in — they log in normally afterward with the
// password they just chose.
app.post("/api/admin/complete-setup", adminRateLimit, async (req, res) => {
  const { email: rawEmail, tempPassword, password, confirmPassword } = req.body || {};

  if (!isAuthorizedAdminEmail(rawEmail) || !tempPassword) {
    return res.status(400).json({ error: "This temporary password is invalid or has expired" });
  }
  if (!password || password.length < 8) {
    return res.status(400).json({ error: "Password must be at least 8 characters" });
  }
  if (password !== confirmPassword) {
    return res.status(400).json({ error: "Passwords don't match" });
  }

  try {
    const admin = await getAdminAuth();
    const tempHash = hashAdminToken(tempPassword);

    if (
      !admin.temp_hash ||
      admin.temp_used ||
      admin.temp_hash !== tempHash ||
      !admin.temp_expires_at ||
      new Date(admin.temp_expires_at).getTime() < Date.now()
    ) {
      return res.status(400).json({ error: "This temporary password is invalid or has expired" });
    }

    const newPasswordHash = await bcrypt.hash(password, 10);
    await db.query(
      `UPDATE admin_auth
       SET password_hash = $1, temp_used = true, updated_at = NOW()
       WHERE id = 1`,
      [newPasswordHash]
    );

    res.json({ ok: true });
  } catch (error) {
    console.error("[admin-auth] complete-setup failed:", error.message);
    res.status(500).json({ error: "Could not set your password — please try again" });
  }
});

// ==================== ACCOUNTS ====================

app.post("/api/auth/register", registerRateLimit, async (req, res) => {
  const { name, email, password, referralCode } = req.body || {};

  if (!name || !email || !password || typeof name !== "string" || typeof email !== "string" || typeof password !== "string") {
    return res.status(400).json({
      error: "Name, email, and password are required"
    });
  }
  if (name.length > 120 || email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    return res.status(400).json({ error: "Enter a valid name and email address" });
  }

  if (password.length < 8) {
    return res.status(400).json({
      error: "Password must be at least 8 characters"
    });
  }

  try {
    const existing = await db.query(
      `SELECT id FROM users WHERE LOWER(email) = LOWER($1)`,
      [email]
    );

    if (existing.rows.length > 0) {
      return res.status(409).json({
        error: "An account with that email already exists"
      });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();

    const result = await db.query(
      `INSERT INTO users (id, name, email, password_hash, email_verified, created_at)
       VALUES ($1, $2, $3, $4, false, $5)
       RETURNING id, name, email, password_hash, phone, email_verified, created_at`,
      [id, name, email, passwordHash, createdAt]
    );

    const user = rowToUser(result.rows[0]);

    try {
      await rewards.awardSignupBonus(
        user.id,
        typeof referralCode === "string" ? referralCode : ""
      );
    } catch (e) {
      console.error("[rewards] signup bonus failed:", e.message);
    }

    // Every new customer gets their Clubcard at registration, whichever client
    // (website or mobile app) called this endpoint. Best-effort: if it fails the
    // card is created the first time it is opened, so it can never block signup.
    try {
      await clubcard.ensureCard(user.id);
    } catch (e) {
      console.error("[clubcard] card creation at registration failed (will retry on first view):", e.message);
    }

    // Best-effort: a verification-email failure must never block account
    // creation — the customer can always use "resend verification" later.
    sendVerificationTokenToUser(user).catch(e =>
      console.error("[auth] Failed to send verification email:", e.message)
    );

    const token = await createSession(user.id);

    res.cookie("session", token, {
      httpOnly: true,
      sameSite: "lax",
      secure: IS_PRODUCTION,
      maxAge: 30 * 24 * 3600 * 1000
    });

    res.status(201).json({
      user: publicUser(user),
      // Native apps have no shared browser cookie jar, so the token is also
      // returned here for them to store in secure storage and send back as
      // an Authorization header (see attachUser below). Web keeps using the
      // httpOnly cookie above exactly as before — nothing changes for it.
      token
    });

  } catch (error) {
    console.error("[auth] Registration failed:", error.message);
    res.status(500).json({
      error: "Could not create account"
    });
  }
});


// Used to spend the same bcrypt time when an email has no account, so login
// response time doesn't reveal which emails are registered.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync("not-a-real-password", 10);

app.post("/api/auth/login", loginRateLimit, async (req, res) => {
  const { email, password } = req.body || {};

  if (!email || !password || typeof email !== "string" || typeof password !== "string") {
    return res.status(400).json({
      error: "Email and password are required"
    });
  }

  try {
    const result = await db.query(
      `SELECT id, name, email, password_hash, phone, email_verified, created_at
       FROM users
       WHERE LOWER(email) = LOWER($1)
       LIMIT 1`,
      [email]
    );

    if (result.rows.length === 0) {
      await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
      return res.status(401).json({
        error: "Incorrect email or password"
      });
    }

    const row = result.rows[0];

    const validPassword = await bcrypt.compare(
      password,
      row.password_hash
    );

    if (!validPassword) {
      return res.status(401).json({
        error: "Incorrect email or password"
      });
    }

    const user = rowToUser(row);

    const token = await createSession(user.id);

    res.cookie("session", token, {
      httpOnly: true,
      sameSite: "lax",
      secure: IS_PRODUCTION,
      maxAge: 30 * 24 * 3600 * 1000
    });

    res.json({
      user: publicUser(user),
      token
    });

  } catch (error) {
    console.error("[auth] Login failed:", error.message);
    res.status(500).json({
      error: "Could not log in"
    });
  }
});

app.get("/api/auth/me", (req, res) => res.json({ user: publicUser(req.user) }));

app.post("/api/auth/logout", async (req, res) => {
  const authHeader = req.headers.authorization || "";
  const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
  const token = req.cookies.session || bearerToken;
  if (token) {
    try {
      await db.query(`DELETE FROM sessions WHERE token = $1`, [token]);
    } catch (error) {
      console.error("[auth] Failed to delete session on logout:", error.message);
      // Still clear the cookie below even if the DB delete failed — the
      // browser should never keep sending a token the user asked to drop.
    }
  }
  res.clearCookie("session");
  res.json({ ok: true });
});

// ---------- Forgot / reset password ----------
// Reset tokens: a random 32-byte token is put in the emailed link; only its
// SHA-256 hash is ever stored (fast + fine here, since the token itself is
// high-entropy and single-use — no need for bcrypt's slow hashing on it,
// that's reserved for the actual account password below).
const RESET_TOKEN_TTL_MS = 30 * 60 * 1000; // 30 minutes

function hashResetToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

app.post("/api/auth/forgot-password", accountEmailRateLimit, async (req, res) => {
  const { email: rawEmail } = req.body || {};
  const email_ = typeof rawEmail === "string" ? rawEmail.trim() : "";
  const genericMessage = "If an account exists for this email, a password reset link has been sent.";

  // Always the same response whether or not the account exists — this is
  // what prevents the endpoint being used to enumerate registered emails.
  if (!email_) return res.json({ message: genericMessage });

  let user;
  try {
    user = await getUserByEmail(email_);
  } catch (error) {
    console.error("[auth] forgot-password lookup failed:", error.message);
    // Same generic response even on a DB error — never leak whether the
    // account exists, and never let a transient DB hiccup crash the process.
    return res.json({ message: genericMessage });
  }
  if (!user) return res.json({ message: genericMessage });

  // Invalidate any earlier unused tokens for this user, so only the most
  // recent reset link is ever valid — a true single-use link per request.
  const token = crypto.randomBytes(32).toString("hex");
  try {
    await db.query(`UPDATE password_resets SET used = true WHERE user_id = $1 AND used = false`, [user.id]);
    await db.query(
      `INSERT INTO password_resets (id, user_id, token_hash, expires_at, used, created_at)
       VALUES ($1,$2,$3,$4,false,$5)`,
      [
        crypto.randomUUID(),
        user.id,
        hashResetToken(token),
        new Date(Date.now() + RESET_TOKEN_TTL_MS).toISOString(),
        new Date().toISOString()
      ]
    );
  } catch (error) {
    console.error("[auth] Failed to store password reset token:", error.message);
    // Same generic response even on a DB error — never leak whether the
    // account exists, and never let a transient DB hiccup crash the process.
    return res.json({ message: genericMessage });
  }

  const resetUrl = `${PUBLIC_URL}/reset-password.html?token=${token}`;
  const result = await email.sendPasswordResetEmail(user.email, user.name, resetUrl).catch(() => ({ delivered: false }));

  const response = { message: genericMessage };
  // Dev-only convenience, per spec: if email isn't actually configured,
  // hand back the link directly so the flow can still be tested without an
  // inbox. Never happens once SMTP_* is set, and never leaks whether the
  // account existed (this branch already returned early above if it didn't).
  // Never in production: if SMTP ever went missing there, this would hand a
  // working reset link for ANY account to whoever asked.
  if (!email.isConfigured && !IS_PRODUCTION) response.devResetUrl = resetUrl;

  res.json(response);
});

app.post("/api/auth/reset-password", accountEmailRateLimit, async (req, res) => {
  const { token, password, confirmPassword } = req.body || {};
  if (!token || typeof token !== "string") {
    return res.status(400).json({ error: "This reset link is invalid or has expired" });
  }
  if (!password || password.length < 8) {
    return res.status(400).json({ error: "Password must be at least 8 characters" });
  }
  if (password !== confirmPassword) {
    return res.status(400).json({ error: "Passwords don't match" });
  }

  let record;
  try {
    const tokenHash = hashResetToken(token);
    const result = await db.query(
      `SELECT * FROM password_resets WHERE token_hash = $1 LIMIT 1`,
      [tokenHash]
    );
    record = result.rows.length ? {
      id: result.rows[0].id,
      userId: result.rows[0].user_id,
      used: result.rows[0].used,
      expiresAt: result.rows[0].expires_at instanceof Date
        ? result.rows[0].expires_at.toISOString()
        : result.rows[0].expires_at
    } : null;
  } catch (error) {
    console.error("[auth] Failed to look up reset token:", error.message);
    return res.status(500).json({ error: "Could not reset your password — please try again" });
  }

  if (!record || record.used || new Date(record.expiresAt).getTime() < Date.now()) {
    return res.status(400).json({ error: "This reset link is invalid or has expired" });
  }

  try {
    const user = await getUserById(record.userId);
    if (!user) {
      return res.status(400).json({ error: "This reset link is invalid or has expired" });
    }

    const newPasswordHash = await bcrypt.hash(password, 10);
    await db.query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [newPasswordHash, user.id]);
    // Sign out every existing session — the usual reason to reset a password
    // is that someone else may have it. Best-effort: never blocks the reset.
    await db.query(`DELETE FROM sessions WHERE user_id = $1`, [user.id]).catch(e => console.error("[auth] Could not clear sessions after reset:", e.message));

    // Single-use: mark this token (and any other still-unused ones for the
    // same user) used immediately so it can never be replayed.
    await db.query(`UPDATE password_resets SET used = true WHERE user_id = $1`, [user.id]);

    // Existing sessions are intentionally left alone — this app doesn't
    // currently track sessions per-device in a way that would let us tell
    // "this customer's other browser" from "an attacker's session", so
    // force-logging-out everywhere isn't clearly safer, just more disruptive.
    res.json({ ok: true });
  } catch (error) {
    console.error("[auth] reset-password failed:", error.message);
    res.status(500).json({ error: "Could not reset your password — please try again" });
  }
});

// ---------- Email verification ----------
// Same pattern as password_resets above: a random token goes in the emailed
// link, only its SHA-256 hash is ever stored, and it's single-use + TTL'd.
const VERIFICATION_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const VERIFICATION_RESEND_COOLDOWN_MS = 60 * 1000; // 1 minute between resends

function hashVerificationToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

// Generates + stores a new verification token for this user and emails it.
// Used at registration and by the resend endpoint. Never throws into the
// caller's request/response flow — callers that need the account to still
// be created even if this fails already .catch() it themselves.
async function sendVerificationTokenToUser(user) {
  const token = crypto.randomBytes(32).toString("hex");
  await db.query(
    `INSERT INTO email_verifications (id, user_id, token_hash, expires_at, used, created_at)
     VALUES ($1,$2,$3,$4,false,$5)`,
    [
      crypto.randomUUID(),
      user.id,
      hashVerificationToken(token),
      new Date(Date.now() + VERIFICATION_TOKEN_TTL_MS).toISOString(),
      new Date().toISOString()
    ]
  );
  const verifyUrl = `${PUBLIC_URL}/verify-email.html?token=${token}`;
  await email.sendVerificationEmail(user.email, user.name, verifyUrl);
}

app.post("/api/auth/verify-email", accountEmailRateLimit, async (req, res) => {
  const { token } = req.body || {};
  if (!token || typeof token !== "string") {
    return res.status(400).json({ error: "This verification link is invalid or has expired" });
  }

  try {
    const tokenHash = hashVerificationToken(token);
    const result = await db.query(
      `SELECT * FROM email_verifications WHERE token_hash = $1 LIMIT 1`,
      [tokenHash]
    );
    if (result.rows.length === 0) {
      return res.status(400).json({ error: "This verification link is invalid or has expired" });
    }
    const record = result.rows[0];
    const expiresAt = record.expires_at instanceof Date ? record.expires_at.getTime() : new Date(record.expires_at).getTime();

    if (record.used || expiresAt < Date.now()) {
      return res.status(400).json({ error: "This verification link is invalid or has expired" });
    }

    await db.query(`UPDATE users SET email_verified = true WHERE id = $1`, [record.user_id]);
    // Single-use: invalidate this token (and any other still-unused ones
    // for the same user) so it can never be replayed.
    await db.query(`UPDATE email_verifications SET used = true WHERE user_id = $1`, [record.user_id]);

    res.json({ ok: true });
  } catch (error) {
    console.error("[auth] verify-email failed:", error.message);
    res.status(500).json({ error: "Could not verify your email — please try again" });
  }
});

app.post("/api/auth/resend-verification", accountEmailRateLimit, async (req, res) => {
  const { email: rawEmail } = req.body || {};
  const email_ = typeof rawEmail === "string" ? rawEmail.trim() : "";
  // Same generic response regardless of what's true, to avoid this endpoint
  // being used to enumerate registered emails — mirrors forgot-password.
  const genericMessage = "If an account exists for this email and isn't verified yet, a new verification link has been sent.";

  if (!email_) return res.json({ message: genericMessage });

  try {
    const user = await getUserByEmail(email_);
    if (!user || user.emailVerified) return res.json({ message: genericMessage });

    // Cooldown: skip sending (but still return the same generic message)
    // if a token was already issued too recently for this user.
    const recent = await db.query(
      `SELECT created_at FROM email_verifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [user.id]
    );
    if (recent.rows.length > 0) {
      const lastSent = recent.rows[0].created_at instanceof Date
        ? recent.rows[0].created_at.getTime()
        : new Date(recent.rows[0].created_at).getTime();
      if (Date.now() - lastSent < VERIFICATION_RESEND_COOLDOWN_MS) {
        return res.json({ message: genericMessage });
      }
    }

    await sendVerificationTokenToUser(user);
  } catch (error) {
    console.error("[auth] resend-verification failed:", error.message);
    // Same generic response even on error — never leak account existence,
    // never let a transient hiccup surface as a scary error to the customer.
  }

  res.json({ message: genericMessage });
});

// ==================== ORDERS ====================

const REPLACEMENT_OPTIONS = new Set(["", "similar", "contact", "refund"]);
const PAYMENT_METHODS = new Set(["card", "points"]);
const STANDARD_DELIVERY_FEE = 5.99;
const FREE_DELIVERY_SUBTOTAL_THRESHOLD = 100; // strictly greater than this is free

// Server-side delivery fee calculation — the only place this is ever
// decided. Never trust a delivery fee from the browser. Used identically
// for points and card orders (Stripe is charged whatever
// this returns).
async function calculateDeliveryFee(userId, subtotal) {
  if (subtotal > FREE_DELIVERY_SUBTOTAL_THRESHOLD) {
    return { fee: 0, reason: "Order over £100" };
  }
  // "First order" = no prior order from this customer that wasn't an
  // abandoned/unpaid card checkout — an abandoned card attempt shouldn't
  // burn the customer's one-time free-delivery offer.
  const result = await db.query(
    `SELECT COUNT(*)::int AS n FROM orders WHERE user_id = $1 AND status != 'awaiting_payment'`,
    [userId]
  );
  if (result.rows[0].n === 0) {
    return { fee: 0, reason: "First order" };
  }
  return { fee: STANDARD_DELIVERY_FEE, reason: null };
}

// Read-only estimate the checkout UI calls live as the basket changes, so
// the customer sees the correct delivery fee and free-delivery reason
// *before* placing the order. Reuses calculateDeliveryFee exactly — the
// real order-creation route below is still what authoritatively decides
// (and re-checks) the fee actually charged; this is display-only.
app.get("/api/checkout/delivery-estimate", requireAuth, async (req, res) => {
  const subtotal = Math.max(0, Math.round((parseFloat(req.query.subtotal) || 0) * 100) / 100);
  try {
    const { fee, reason } = await calculateDeliveryFee(req.user.id, subtotal);
    res.json({ deliveryFee: fee, deliveryFreeReason: reason });
  } catch (error) {
    console.error("[orders] delivery estimate failed:", error.message);
    res.status(500).json({ error: "Could not estimate delivery fee" });
  }
});

app.post("/api/orders", requireAuth, async (req, res) => {
  const { items, paymentMethod, address, orderNote, pointsToUse, phone, platform, newsletterCouponCode } = req.body || {};
  if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: "Your basket is empty" });
  if (!PAYMENT_METHODS.has(paymentMethod)) return res.status(400).json({ error: "Choose a payment method" });
  // Only known text fields are kept, trimmed and length-limited — the whole
  // client-supplied object used to be stored as-is.
  const ADDRESS_FIELDS = { line1: 200, line2: 200, city: 100, county: 100, postcode: 20, country: 100 };
  const cleanAddress = {};
  if (address && typeof address === "object") {
    for (const [field, maxLen] of Object.entries(ADDRESS_FIELDS)) {
      if (typeof address[field] === "string" && address[field].trim()) cleanAddress[field] = address[field].trim().slice(0, maxLen);
    }
  }
  if (!cleanAddress.line1 || !cleanAddress.city || !cleanAddress.postcode) {
    return res.status(400).json({ error: "A delivery address is required" });
  }
  if (items.length > 100) return res.status(400).json({ error: "Too many items in one order" });
  const cleanPhone = normaliseUkCheckoutPhone(phone);
  if (!cleanPhone) return res.status(400).json({ error: "Enter a valid UK mobile number, such as 07123 456789" });
  if (paymentMethod === "card" && !stripe) {
    return res.status(400).json({ error: "Card payment isn't configured on this server yet. Please try again later." });
  }

  // Never trust client-supplied prices — recompute from the live catalogue.
  let products;
  try {
    products = await getProducts();
  } catch (error) {
    console.error("[orders] Failed to load catalogue for order validation:", error.message);
    return res.status(500).json({ error: "Could not verify product prices — please try again" });
  }
  const lineItems = [];
  let subtotalPence = 0;
  for (const item of items) {
    const p = products.find(x => x.id === item.productId);
    if (!p) return res.status(400).json({ error: `Product ${item.productId} no longer exists` });
    if (p.available === false) return res.status(409).json({ error: `${p.name} is sold out. Remove it from your basket to continue.` });
    const customRequested = item.purchaseMode === "custom_quantity";
    if (p.customQuantity?.enabled === true) {
      const hasFixedOptions = Array.isArray(p.variations) && p.variations.length > 0;
      if (!customRequested && !hasFixedOptions) return res.status(400).json({ error: `Choose a quantity for "${p.name}"` });
    }
    if (customRequested && p.customQuantity?.enabled === true) {
      const checked = CustomQuantity.validateCustomQuantity(p.customQuantity, item);
      if (!checked.ok) {
        const messages = { invalid_quantity: "Enter a valid quantity with up to 3 decimal places", below_minimum: `The minimum quantity for ${p.name} is ${p.customQuantity.minQuantity}`, invalid_step: `Choose a valid quantity step for ${p.name}`, insufficient_stock: `${p.name} has insufficient stock`, invalid_unit: `Choose the configured unit for ${p.name}` };
        return res.status(checked.reason === "insufficient_stock" ? 409 : 400).json({ error: messages[checked.reason] || `Custom quantity is unavailable for ${p.name}` });
      }
      const replacement = REPLACEMENT_OPTIONS.has(item.replacement) ? item.replacement : "";
      const note = typeof item.note === "string" ? item.note.trim().slice(0, 300) : "";
      const brands = Array.isArray(p.brands) ? p.brands.map(b => String(b).trim()).filter(Boolean) : [];
      const brand = typeof item.brand === "string" ? item.brand.trim() : "";
      if (brands.length && !brand) return res.status(400).json({ error: `Please select a brand for "${p.name}"` });
      if (brand && !brands.includes(brand)) return res.status(400).json({ error: `Invalid brand selected for "${p.name}"` });
      const line = { productId: p.id, name: p.name, price: checked.unitPrice, qty: checked.quantity, customQuantity: true, customUnit: checked.unit, unitPrice: checked.unitPrice, lineTotal: checked.lineTotal, lineTotalPence: checked.lineTotalPence, brand, replacement, note };
      lineItems.push(line);
      subtotalPence += checked.lineTotalPence;
      if (!Number.isSafeInteger(subtotalPence)) return res.status(400).json({ error: "Order total is too large" });
      continue;
    }
    if (customRequested) return res.status(409).json({ error: `Custom quantity ordering is not enabled for ${p.name}` });
    const qty = Math.min(99, Math.max(1, parseInt(item.qty, 10) || 1));
    const variations = Array.isArray(p.variations) ? p.variations : [];
    let variation = null;
    if (variations.length) {
      const variationId = Number(item.variationId);
      if (!Number.isSafeInteger(variationId) || variationId < 1) return res.status(400).json({ error: `Choose a size for "${p.name}"` });
      variation = variations.find(v => Number(v.id) === variationId);
      if (!variation) return res.status(400).json({ error: `That size is no longer available for "${p.name}"` });
      // JSONB is a display/price fallback only. Inventory must have an
      // explicit authoritative product_variations row before checkout.
      if (variation.source !== "table") return res.status(409).json({ error: `${variation.size} of ${p.name} is not yet enabled for ordering` });
      if (variation.available === false || variation.stock < qty) return res.status(409).json({ error: `${variation.size} of ${p.name} is out of stock or has insufficient stock` });
    } else if (item.variationId !== undefined && item.variationId !== null && item.variationId !== "") {
      return res.status(400).json({ error: `This product no longer has that size option` });
    }

    // Per-item replacement preference and special instruction, captured in
    // the product-options step before the item ever reaches the basket.
    const replacement = REPLACEMENT_OPTIONS.has(item.replacement) ? item.replacement : "";
    const note = typeof item.note === "string" ? item.note.trim().slice(0, 300) : "";
    const availableBrands = Array.isArray(p.brands) ? p.brands.map(b => String(b).trim()).filter(Boolean) : [];
    const brand = typeof item.brand === "string" ? item.brand.trim() : "";

    if(availableBrands.length){
      if(!brand) return res.status(400).json({ error: `Please select a brand for "${p.name}"` });
      if(!availableBrands.includes(brand)) return res.status(400).json({ error: `Invalid brand selected for "${p.name}"` });
    }

    const price = variation ? variation.price : p.price;
    lineItems.push({ productId: p.id, variationId: variation?.id || null, size: variation?.size || "", variationLabel: variation?.label || variation?.size || "", sku: variation?.sku || "", name: p.name, price, qty, brand, replacement, note });
    subtotalPence += Math.round(price * 100) * qty;
    if (!Number.isSafeInteger(subtotalPence)) return res.status(400).json({ error: "Order total is too large" });
  }
  const subtotal = subtotalPence / 100;

  let cleanNewsletterCoupon = "";
  let newsletterDiscount = 0;
  if (newsletterCouponCode) {
    const offer = await newsletter.validateCoupon(newsletterCouponCode, req.user);
    if (!offer.ok) return res.status(400).json({ error: offer.error });
    cleanNewsletterCoupon = offer.code;
    newsletterDiscount = Math.round(subtotal * 0.05 * 100) / 100;
  }

  // ---- Delivery fee (server-side, authoritative — see calculateDeliveryFee) ----
  let deliveryFee, deliveryFreeReason;
  try {
    ({ fee: deliveryFee, reason: deliveryFreeReason } = await calculateDeliveryFee(req.user.id, subtotal));
  } catch (error) {
    console.error("[orders] Failed to calculate delivery fee:", error.message);
    return res.status(500).json({ error: "Could not process your order — please try again" });
  }
  const grandTotal = Math.round((subtotal - newsletterDiscount + deliveryFee) * 100) / 100;

  // Order-level note (e.g. "deliver after 5pm") — separate from each item's
  // own special instruction above.
  const cleanOrderNote = typeof orderNote === "string" ? orderNote.trim().slice(0, 300) : "";

  // ---- Points as payment ----
  // Reuses the same points-per-pound rate already established for voucher
  // redemption (settings.voucherPointsPerPound), so "1 point" means the same
  // thing everywhere in the app — no second conversion rate invented here.
  // Points are applied against the grand total (subtotal + delivery), so a
  // customer with enough points can cover the delivery fee too.
  let rewardsSettings, rewardsAccount;
  try {
    rewardsSettings = await rewards.readSettings();
    rewardsAccount = await rewards.getOrCreateAccount(req.user.id);
  } catch (error) {
    console.error("[orders] Failed to load rewards data:", error.message);
    return res.status(500).json({ error: "Could not process your order — please try again" });
  }
  let pointsUsed = 0;
  let pointsValue = 0;
  if (pointsToUse !== undefined && pointsToUse !== null && pointsToUse !== 0) {
    if (await clubcard.isSuspended(req.user.id)) {
      return res.status(403).json({ error: "Your Clubcard is suspended, so points can't be used right now. Please contact us for help." });
    }
    pointsUsed = parseInt(pointsToUse, 10);
    if (!Number.isInteger(pointsUsed) || pointsUsed < 0) {
      return res.status(400).json({ error: "Invalid points amount" });
    }
    if (pointsUsed > rewardsAccount.pointsBalance) {
      return res.status(400).json({ error: "You don't have enough points for that" });
    }
    // Never let requested points exceed what's actually needed for this order.
    const maxUsefulPoints = Math.ceil(grandTotal * rewardsSettings.voucherPointsPerPound);
    if (pointsUsed > maxUsefulPoints) pointsUsed = maxUsefulPoints;
    pointsValue = Math.round((pointsUsed / rewardsSettings.voucherPointsPerPound) * 100) / 100;
    if (pointsValue > grandTotal) pointsValue = grandTotal;
  }

  let amountDue = Math.round((grandTotal - pointsValue) * 100) / 100;
  if (amountDue < 0) amountDue = 0;

  if (paymentMethod === "points" && amountDue > 0) {
    return res.status(400).json({ error: "Your points don't cover the full order. Choose card payment or use more points." });
  }

  const fullyCoveredByPoints = amountDue <= 0 && pointsUsed > 0;
  const effectivePaymentMethod = fullyCoveredByPoints ? "points" : paymentMethod;
  // Points-only orders are confirmed after the points debit succeeds.
  // Card orders stay "awaiting_payment" until Stripe confirms payment.
  const confirmedNow = effectivePaymentMethod === "points";

  const order = {
    id: crypto.randomUUID(),
    userId: req.user.id,
    customerName: req.user.name,
    customerEmail: req.user.email,
    phone: cleanPhone,
    items: lineItems,
    subtotal,
    newsletterDiscount,
    newsletterCouponCode: cleanNewsletterCoupon,
    deliveryFee,
    deliveryFreeReason,
    total: grandTotal,
    pointsUsed,
    pointsValue,
    amountDue,
    pointsDeducted: false,
    paymentMethod: effectivePaymentMethod,
    address: cleanAddress,
    orderNote: cleanOrderNote,
    status: confirmedNow ? "pending" : "awaiting_payment",
    createdAt: new Date().toISOString()
  };

  // Deduct points only once the order is actually confirmed. For points
  // orders that's right now; for card orders it happens later in
  // /api/orders/:id/confirm-card-payment, after Stripe confirms payment.
  // awardPoints() is idempotent per refId, so this can never double-deduct
  // even if this route or the confirm endpoint somehow runs twice.
  if (confirmedNow && pointsUsed > 0) {
    try {
      const tx = await rewards.awardPoints({
        userId: req.user.id, type: "payment", points: -pointsUsed,
        reason: `Used as payment for order ${order.id.slice(0, 8)}`,
        orderId: order.id, refId: `payment:${order.id}`
      });
      if (!tx || tx.error) {
        return res.status(tx && tx.error === "insufficient_points" ? 409 : 500).json({
          error: tx && tx.error === "insufficient_points"
            ? "Your points balance changed. Please review your points and try again."
            : "Could not verify your points payment — please try again"
        });
      }
      order.pointsDeducted = true;
    } catch (error) {
      console.error("[orders] Failed to deduct points for order:", error.message);
      return res.status(500).json({ error: "Could not process your order — please try again" });
    }
  }

  let unavailableProduct = null;
  let resultPriceChanged = false;
  try {
    const result = await insertOrderIfProductsAvailable(order);
    unavailableProduct = result.unavailableProduct;
    resultPriceChanged = !!result.priceChanged;
    if (result.couponError) {
      if (order.pointsDeducted) {
        await rewards.awardPoints({ userId:req.user.id,type:"payment_reversal",points:pointsUsed,reason:"Refund: newsletter offer validation failed",orderId:null,refId:`payment-reversal:${order.id}`,allowNegativeBalance:true }).catch(e => console.error("[rewards] CRITICAL: points refund after offer failure:", e.message));
      }
      return res.status(409).json({ error: result.couponError });
    }
  } catch (error) {
    console.error("[orders] Failed to save order:", error.message);
    // Points were already deducted above for points orders — give them
    // back, otherwise a failed save silently costs the customer their points.
    if (order.pointsDeducted) {
      await rewards.awardPoints({
        userId: req.user.id, type: "payment_reversal", points: pointsUsed,
        reason: "Refund: order could not be saved", orderId: null, refId: `payment-reversal:${order.id}`,
        allowNegativeBalance: true
      }).catch(e => console.error("[rewards] CRITICAL: failed to refund points after failed order save:", e.message));
    }
    return res.status(500).json({ error: "Could not save your order — please try again" });
  }
  if (unavailableProduct) {
    if (order.pointsDeducted) {
      await rewards.awardPoints({
        userId: req.user.id, type: "payment_reversal", points: pointsUsed,
        reason: "Refund: product became unavailable", orderId: null, refId: `payment-reversal:${order.id}`,
        allowNegativeBalance: true
      }).catch(e => console.error("[rewards] CRITICAL: failed to refund points after unavailable product:", e.message));
    }
    return res.status(409).json({ error: `${unavailableProduct} is sold out. Remove it from your basket and place your order again.` });
  }
  if (resultPriceChanged) {
    if (order.pointsDeducted) await rewards.awardPoints({ userId:req.user.id,type:"payment_reversal",points:pointsUsed,reason:"Refund: product price changed",orderId:null,refId:`payment-reversal:${order.id}`,allowNegativeBalance:true }).catch(e=>console.error("[rewards] CRITICAL: failed to refund points after price change:",e.message));
    return res.status(409).json({ error: "A product price changed during checkout. Review your basket and try again." });
  }
  if (order.items.some(item => item.variationId)) broadcastCatalogueUpdate({ type: "variation-stock-updated" });
  if (order.items.some(item => item.customQuantity === true)) broadcastCatalogueUpdate({ type: "custom-quantity-stock-updated" });

  // Best-effort: save the phone number on the account so future checkouts
  // can prefill it. Never blocks the order response.
  saveUserPhoneIfMissing(req.user.id, cleanPhone).catch(e =>
    console.error("[orders] Failed to save phone on user record:", e.message)
  );

  // "Order successfully placed" email — sent for every payment method,
  // right away (including card orders still awaiting payment, so the
  // customer has a record their order was received).
  sendOrderPlacedEmailOnce(order);
  orderSms.notify(order, "order_placed"); // independent of the email above; never throws

  if (confirmedNow) {
    notifyNewOrder(order);
    return res.status(201).json({ order });
  }

  // Card payment for the remaining balance. If points cover part of the
  // order, Stripe is only ever charged the discounted amountDue — as a
  // single consolidated line item, since Stripe Checkout has no concept of
  // a negative "points discount" line.
  const stripeLineItems = pointsUsed > 0 || newsletterDiscount > 0
    ? [{
        price_data: {
          currency: "gbp",
          product_data: { name: `MyShopSwift order${newsletterDiscount ? " (includes newsletter 5% offer)" : ""}${pointsUsed ? ` (£${pointsValue.toFixed(2)} paid with points)` : ""}` },
          unit_amount: Math.round(amountDue * 100)
        },
        quantity: 1
      }]
    : lineItems.map(li => li.customQuantity ? ({
        price_data: { currency: "gbp", product_data: { name: `${li.name} (${li.qty} ${li.customUnit})` }, unit_amount: li.lineTotalPence },
        quantity: 1
      }) : ({
        price_data: {
          currency: "gbp",
          product_data: { name: [li.name, li.size, li.brand].filter(Boolean).join(" — ") },
          unit_amount: Math.round(li.price * 100)
        },
        quantity: li.qty
      }));

  // Delivery fee must be included in what Stripe actually charges — added
  // as its own line item whenever it isn't already folded into the
  // points-consolidated line above.
  if (pointsUsed === 0 && newsletterDiscount === 0 && deliveryFee > 0) {
    stripeLineItems.push({
      price_data: {
        currency: "gbp",
        product_data: { name: "Delivery" },
        unit_amount: Math.round(deliveryFee * 100)
      },
      quantity: 1
    });
  }

  try {
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      line_items: stripeLineItems,
      // The mobile app has no PUBLIC_URL web page to land on — it opens this
      // checkout in an in-app browser session and needs Stripe to redirect
      // back to a custom URL scheme so control returns to the app. Web
      // behaviour (the default) is completely unchanged.
      success_url: platform === "mobile"
        ? `myshopswift://payment-result?order=${order.id}&paid=1&session_id={CHECKOUT_SESSION_ID}`
        : `${PUBLIC_URL}/?order=${order.id}&paid=1&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: platform === "mobile"
        ? `myshopswift://payment-result?order=${order.id}&paid=0`
        : `${PUBLIC_URL}/?order=${order.id}&paid=0`,
      metadata: { orderId: order.id, pointsUsed: String(pointsUsed) }
    });
    res.status(201).json({ order, checkoutUrl: session.url });
  } catch (error) {
    console.error("[orders] Stripe checkout session creation failed:", error.message);
    await cancelOrderAndRestockVariations(order.id).catch(e => console.error("[orders] Failed to release reserved size stock:", e.message));
    if (order.newsletterCouponCode) {
      await newsletter.releaseCoupon(order.id).catch(e => console.error("[newsletter] offer release failed:", e.code || "database_error"));
    }
    res.status(500).json({ error: "Could not start card checkout" });
  }
});

// Release a first-order newsletter offer when the customer explicitly
// returns from Stripe's cancel URL. The order stays visible as cancelled.
app.post("/api/orders/:id/cancel-card-checkout", requireAuth, async (req,res) => {
  try {
    const order=await getOrderById(req.params.id);
    if(!order||order.userId!==req.user.id)return res.status(404).json({error:"Order not found"});
    if(order.status==="awaiting_payment"){
      await cancelOrderAndRestockVariations(order.id);
      if(order.newsletterCouponCode)await newsletter.releaseCoupon(order.id);
      order.status="cancelled";
    }
    res.json({ok:true,status:order.status});
  }catch(error){console.error("[orders] Failed to cancel card checkout:",error.message);res.status(500).json({error:"Could not update cancelled checkout"});}
});

// Confirms a card order really was paid before treating it as confirmed —
// this is what points deduction and order status both wait on for card
// orders, since Stripe's success_url redirect alone isn't proof of payment
// (a customer could navigate there without paying). Idempotent: safe to
// call more than once for the same order (e.g. the customer refreshing the
// success page) — awardPoints()'s refId check prevents a double deduction,
// and the status is simply re-set to the same value.
app.post("/api/orders/:id/confirm-card-payment", requireAuth, async (req, res) => {
  const { sessionId } = req.body || {};
  if (!stripe) return res.status(400).json({ error: "Card payment isn't configured on this server" });
  if (!sessionId) return res.status(400).json({ error: "Missing session id" });

  let order;
  try {
    order = await getOrderById(req.params.id);
  } catch (error) {
    console.error("[orders] Failed to load order for confirmation:", error.message);
    return res.status(500).json({ error: "Could not verify this order" });
  }
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (order.userId !== req.user.id) return res.status(403).json({ error: "That's not your order" });

  let session;
  try {
    session = await stripe.checkout.sessions.retrieve(sessionId);
  } catch (e) {
    return res.status(400).json({ error: "Could not verify payment with Stripe" });
  }
  if (!session || !session.metadata || session.metadata.orderId !== order.id) {
    return res.status(400).json({ error: "This payment session doesn't match this order" });
  }
  if (session.payment_status !== "paid") {
    return res.status(400).json({ error: "Payment hasn't completed yet" });
  }

  if (order.status === "cancelled") {
    console.warn(`[orders] CRITICAL: payment verified for CANCELLED order ${order.id.slice(0, 8)} — refund or reinstate it manually in Stripe/admin`);
    return res.status(409).json({ error: "This order was cancelled. Please contact our support team about your payment." });
  }

  await orderPayments.recordConfirmation(order.id, "return_page", session.id);

  if (order.status === "awaiting_payment") {
    order.status = "pending";
  }

  if (order.pointsUsed > 0 && !order.pointsDeducted) {
    try {
      const account = await rewards.getOrCreateAccount(order.userId);
      if (account.pointsBalance < order.pointsUsed) {
        // Balance changed since the order was placed (e.g. spent elsewhere) —
        // never deduct into negative. No points_issue column exists on the
        // real orders table, so this is logged for manual admin follow-up
        // rather than persisted on the order the way the old JSON version did.
        console.warn(`[orders] Order ${order.id}: insufficient points balance at payment confirmation`);
      } else {
        const tx = await rewards.awardPoints({
          userId: order.userId, type: "payment", points: -order.pointsUsed,
          reason: `Used as payment for order ${order.id.slice(0, 8)}`,
          orderId: order.id, refId: `payment:${order.id}`
        });
        if (tx && !tx.error) order.pointsDeducted = true;
      }
    } catch (error) {
      console.error("[orders] Failed to deduct points at payment confirmation:", error.message);
      return res.status(500).json({ error: "Payment verified but could not finalize points — contact support" });
    }
  }

  try {
    await updateOrderAfterPaymentConfirmation(order.id, {
      status: order.status,
      pointsDeducted: order.pointsDeducted
    });
  } catch (error) {
    console.error("[orders] Failed to save order after confirmation:", error.message);
    return res.status(500).json({ error: "Payment verified but could not update the order — contact support" });
  }

  notifyNewOrder(order);
  sendPaymentConfirmedEmailOnce(order);
  orderSms.notify(order, "payment_confirmed"); // Stripe session verified as paid above
  res.json({ order });
});

app.get("/api/account/addresses", requireAuth, async (req,res)=>{try{const r=await db.query(`SELECT id,recipient_name AS "recipientName",phone,line1,line2,city,county,postcode,is_default AS "isDefault" FROM customer_addresses WHERE user_id=$1 ORDER BY is_default DESC,created_at DESC`,[req.user.id]);res.json({addresses:r.rows});}catch(e){console.error("[addresses] load failed:",e.message);res.status(500).json({error:"Could not load saved addresses"});}});
app.post("/api/account/addresses", requireAuth, async (req,res)=>{const b=req.body||{};const fields=["recipientName","phone","line1","city","postcode"];if(fields.some(k=>typeof b[k]!=="string"||!b[k].trim()))return res.status(400).json({error:"Complete the required address fields"});try{const client=await db.connect();try{await client.query("BEGIN");if(b.isDefault)await client.query(`UPDATE customer_addresses SET is_default=false WHERE user_id=$1`,[req.user.id]);const r=await client.query(`INSERT INTO customer_addresses(user_id,recipient_name,phone,line1,line2,city,county,postcode,is_default) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,[req.user.id,b.recipientName.trim().slice(0,160),b.phone.trim().slice(0,30),b.line1.trim().slice(0,200),String(b.line2||"").trim().slice(0,200),b.city.trim().slice(0,100),String(b.county||"").trim().slice(0,100),b.postcode.trim().slice(0,20),!!b.isDefault]);await client.query("COMMIT");res.status(201).json({id:r.rows[0].id});}catch(e){await client.query("ROLLBACK");throw e;}finally{client.release();}}catch(e){console.error("[addresses] create failed:",e.message);res.status(500).json({error:"Could not save address"});}});
app.put("/api/account/addresses/:id", requireAuth, async (req,res)=>{const b=req.body||{};if(["recipientName","phone","line1","city","postcode"].some(k=>typeof b[k]!=="string"||!b[k].trim()))return res.status(400).json({error:"Complete the required address fields"});try{const client=await db.connect();try{await client.query("BEGIN");if(b.isDefault)await client.query(`UPDATE customer_addresses SET is_default=false WHERE user_id=$1`,[req.user.id]);const r=await client.query(`UPDATE customer_addresses SET recipient_name=$1,phone=$2,line1=$3,line2=$4,city=$5,county=$6,postcode=$7,is_default=$8 WHERE id=$9 AND user_id=$10`,[String(b.recipientName||"").trim().slice(0,160),String(b.phone||"").trim().slice(0,30),String(b.line1||"").trim().slice(0,200),String(b.line2||"").trim().slice(0,200),String(b.city||"").trim().slice(0,100),String(b.county||"").trim().slice(0,100),String(b.postcode||"").trim().slice(0,20),!!b.isDefault,req.params.id,req.user.id]);await client.query("COMMIT");res.json({ok:r.rowCount===1});}catch(e){await client.query("ROLLBACK");throw e;}finally{client.release();}}catch(e){console.error("[addresses] update failed:",e.message);res.status(500).json({error:"Could not update address"});}});
app.delete("/api/account/addresses/:id", requireAuth, async (req,res)=>{try{const r=await db.query(`DELETE FROM customer_addresses WHERE id=$1 AND user_id=$2`,[req.params.id,req.user.id]);res.json({ok:r.rowCount===1});}catch(e){console.error("[addresses] delete failed:",e.message);res.status(500).json({error:"Could not delete address"});}});

app.get("/api/orders/mine", requireAuth, async (req, res) => {
  try {
    const orders = await getOrdersByUser(req.user.id);
    res.json({ orders });
  } catch (error) {
    console.error("[orders] Failed to load customer orders:", error.message);
    res.status(500).json({ error: "Could not load your orders" });
  }
});

// A customer order detail lookup is always bound to the authenticated owner.
// Images are looked up from the current catalogue while item names/prices stay
// on the order snapshot, so historical order totals are never recalculated.
app.get("/api/orders/:id", requireAuth, async (req, res) => {
  try {
    const order = await getOrderById(req.params.id);
    if (!order || String(order.userId) !== String(req.user.id)) {
      return res.status(404).json({ error: "Order not found" });
    }
    let products = [];
    try { products = await getProducts(); } catch (_) {}
    const byId = new Map(products.map(product => [String(product.id), product]));
    order.items = (order.items || []).map(item => ({
      ...item,
      image: byId.get(String(item.productId))?.image || item.image || ""
    }));
    res.json({ order });
  } catch (error) {
    console.error("[orders] Failed to load customer order details:", error.message);
    res.status(500).json({ error: "Could not load this order" });
  }
});

app.get("/api/orders", requireAdmin, async (req, res) => {
  try {
    const orders = await getAllOrders();
    res.json({ orders });
  } catch (error) {
    console.error("[orders] Failed to load admin order list:", error.message);
    res.status(500).json({ error: "Could not load orders" });
  }
});

const ORDER_STATUSES = ["pending", "awaiting_payment", "processing", "shipped", "delivered", "cancelled"];
app.put("/api/orders/:id/status", requireAdmin, async (req, res) => {
  const { status } = req.body || {};
  if (!ORDER_STATUSES.includes(status)) return res.status(400).json({ error: "Invalid status" });

  let order;
  try {
    order = await getOrderById(req.params.id);
    if (!order) return res.status(404).json({ error: "Order not found" });
    const previousStatus = order.status;

    // An order may only be delivered — or moved on from "awaiting_payment" — once its card
    // payment is proven. Proof comes from this server's own Stripe-verified records and from
    // Stripe itself, never from the request or the dashboard. Cancelling stays possible.
    // (Re-saving the status an order already has is a no-op and is not re-checked.)
    const movesOnFromAwaitingPayment = previousStatus === "awaiting_payment" && status !== "awaiting_payment" && status !== "cancelled";
    if (status !== previousStatus && (status === "delivered" || movesOnFromAwaitingPayment)) {
      const check = await orderPayments.verifyForDelivery(order);
      if (!check.ok) return res.status(check.httpStatus).json({ error: check.message, code: check.code });
      if (check.via === "stripe" && order.status === "awaiting_payment") {
        // Stripe has the money but the confirmation never reached us (e.g. a missed webhook): finish it properly.
        await finalizeVerifiedCardPayment(order, check.session.id, "admin_stripe_check");
      }
    }

    order.status = status;
    if(status === "cancelled" && previousStatus !== "cancelled") await cancelOrderAndRestockVariations(order.id);
    else await setOrderStatus(order.id, status);
    if (status === "cancelled" && previousStatus !== "cancelled" && order.newsletterCouponCode) {
      await newsletter.releaseCoupon(order.id).catch(error => console.error("[newsletter] offer release failed:", error.code || "database_error"));
    }

    // Rewards: "delivered" is the qualifying/completed status for this
    // project's order lifecycle. Award on entry, reverse on exit — both
    // idempotent, so re-saving the same status twice is always safe.
    // Points are earned on the merchandise subtotal only, not the delivery
    // fee — pass a total override for this call so the earn rate keeps
    // meaning what it always meant, before delivery fees existed.
    try {
      if (status === "delivered" && previousStatus !== "delivered") {
        await rewards.processQualifyingPurchase({ ...order, total: order.subtotal });
      } else if (previousStatus === "delivered" && status !== "delivered") {
        await rewards.reverseQualifyingPurchase({ ...order, total: order.subtotal });
      }
    } catch (e) { console.error("[rewards] order status reward handling failed:", e.message); }

    // Customer-facing status email — only when the status actually changed,
    // so re-saving the same value in the dropdown never resends it.
    if (status !== previousStatus) {
      sendOrderStatusEmail(order);
      // SMS for the same genuine status change (processing / shipped /
      // delivered / cancelled). Deduped per order+event, never throws.
      const smsEvent = smsLib.STATUS_TO_EVENT[status];
      if (smsEvent) orderSms.notify(order, smsEvent);
    }

    res.json({ order });
  } catch (error) {
    console.error("[orders] Failed to update order status:", error.message);
    res.status(500).json({ error: "Could not update order status" });
  }
});

// ==================== ADMIN: CUSTOMER SMS ====================
// Read-only view of what was attempted/delivered, plus a safe retry. Provider
// credentials are never returned — only whether SMS is configured.
app.get("/api/admin/sms-notifications", requireAdmin, async (req, res) => {
  try {
    res.json({ ...orderSms.info(), notifications: await orderSms.list() });
  } catch (error) {
    console.error("[sms] Failed to load SMS notifications:", smsLib.redact(error.message));
    res.status(500).json({ error: "Could not load SMS notifications" });
  }
});

app.post("/api/admin/sms-notifications/:id/retry", requireAdmin, async (req, res) => {
  try {
    const result = await orderSms.retry(req.params.id);
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json({ notification: result.notification });
  } catch (error) {
    console.error("[sms] Retry failed:", smsLib.redact(error.message));
    res.status(500).json({ error: "Could not retry this SMS" });
  }
});

// ==================== ADMIN NOTIFICATIONS ====================

// Real-time stream. EventSource sends cookies automatically for a
// same-origin URL, so the normal cookie-based requireAdmin works here too —
// no key-in-the-URL workaround needed anymore.
app.get("/api/admin/notifications/stream", requireAdmin, async (req, res) => {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no" // disable proxy buffering (e.g. nginx) so events arrive immediately
  });
  const initialUnreadCount = await notifications.unreadCount().catch(() => 0);
  res.write(`event: connected\ndata: ${JSON.stringify({ unreadCount: initialUnreadCount })}\n\n`);

  notifications.subscribe(res);

  // Keep the connection alive through proxies/load balancers that close
  // idle connections; a comment line is invisible to EventSource listeners.
  const heartbeat = setInterval(() => {
    try { res.write(":heartbeat\n\n"); } catch (e) { /* connection already gone */ }
  }, 25000);

  req.on("close", () => {
    clearInterval(heartbeat);
    notifications.unsubscribe(res);
  });
});

app.get("/api/admin/notifications", requireAdmin, async (req, res) => {
  try {
    const unreadOnly = req.query.filter === "unread";
    const [list, unreadCount] = await Promise.all([
      notifications.list({ unreadOnly }),
      notifications.unreadCount()
    ]);
    res.json({ notifications: list, unreadCount });
  } catch (error) {
    console.error("[notifications] Failed to load notifications:", error.message);
    res.status(500).json({ error: "Could not load notifications" });
  }
});

app.post("/api/admin/notifications/:id/read", requireAdmin, async (req, res) => {
  try {
    const n = await notifications.markRead(req.params.id);
    if (!n) return res.status(404).json({ error: "Notification not found" });
    res.json({ notification: n, unreadCount: await notifications.unreadCount() });
  } catch (error) {
    console.error("[notifications] Failed to mark notification read:", error.message);
    res.status(500).json({ error: "Could not update notification" });
  }
});

app.post("/api/admin/notifications/read-all", requireAdmin, async (req, res) => {
  try {
    await notifications.markAllRead();
    res.json({ ok: true, unreadCount: await notifications.unreadCount() });
  } catch (error) {
    console.error("[notifications] Failed to mark all notifications read:", error.message);
    res.status(500).json({ error: "Could not update notifications" });
  }
});

app.delete("/api/admin/notifications/:id", requireAdmin, async (req, res) => {
  try {
    const removed = await notifications.remove(req.params.id);
    if (!removed) return res.status(404).json({ error: "Notification not found" });
    res.json({ ok: true, unreadCount: await notifications.unreadCount() });
  } catch (error) {
    console.error("[notifications] Failed to delete notification:", error.message);
    res.status(500).json({ error: "Could not delete notification" });
  }
});

// ==================== CUSTOMERS (admin) ====================

app.get("/api/customers", requireAdmin, async (req, res) => {
  try {
    const users = (await getAllUsers()).map(publicUser);
    const orders = await getAllOrders();
    const withStats = users.map(u => ({
      ...u,
      orderCount: orders.filter(o => o.userId === u.id).length,
      totalSpent: Math.round(orders.filter(o => o.userId === u.id).reduce((s, o) => s + o.total, 0) * 100) / 100
    }));
    res.json({ customers: withStats });
  } catch (error) {
    console.error("[customers] Failed to load customers:", error.message);
    res.status(500).json({ error: "Could not load customers" });
  }
});

// ==================== REWARDS / LOYALTY ====================

function referralLinkFor(code) {
  return `${PUBLIC_URL}/?ref=${encodeURIComponent(code)}`;
}

// ---- customer-facing ----

app.get("/api/rewards/me", requireAuth, async (req, res) => {
  try {
    const [settings, account, transactions, vouchers, referrals] = await Promise.all([
      rewards.readSettings(),
      rewards.getOrCreateAccount(req.user.id),
      rewards.readTransactions(),
      rewards.readVouchers(),
      rewards.readReferrals()
    ]);
    const myTransactions = transactions.filter(t => t.userId === req.user.id);
    const myVouchers = vouchers.filter(v => v.userId === req.user.id)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    const myReferrals = referrals.filter(r => r.referrerUserId === req.user.id);

    res.json({
      balance: account.pointsBalance,
      referralCode: account.referralCode,
      referralLink: referralLinkFor(account.referralCode),
      referredBy: account.referredBy ? true : false,
      referrals: {
        total: myReferrals.length,
        rewarded: myReferrals.filter(r => r.status === "rewarded").length,
        pending: myReferrals.filter(r => r.status === "pending").length
      },
      transactions: myTransactions.slice(0, 50),
      vouchers: myVouchers,
      howToEarn: {
        accountCreation: settings.accountCreation,
        purchaseAmountPerPoint: settings.purchaseAmountPerPoint,
        referral: settings.referral,
        review: settings.review,
        repeatPurchaseBonus: settings.repeatPurchaseBonus,
        voucherPointsPerPound: settings.voucherPointsPerPound
      }
    });
  } catch (error) {
    console.error("[rewards] Failed to load rewards/me:", error.message);
    res.status(500).json({ error: "Could not load your rewards" });
  }
});

app.post("/api/rewards/redeem", requireAuth, async (req, res) => {
  try {
    if (await clubcard.isSuspended(req.user.id)) {
      return res.status(403).json({ error: "Your Clubcard is suspended, so points can't be redeemed right now. Please contact us for help." });
    }
    const points = parseInt((req.body || {}).points, 10);
    const result = await rewards.redeemPoints(req.user.id, points);
    if (result.error) return res.status(400).json({ error: result.error });
    res.status(201).json(result);
  } catch (error) {
    console.error("[rewards] Redemption failed:", error.message);
    res.status(500).json({ error: "Could not redeem points" });
  }
});

// ---- admin ----

app.get("/api/rewards/admin/overview", requireAdmin, async (req, res) => {
  try {
    res.json(await rewards.overview());
  } catch (error) {
    console.error("[rewards] Failed to load admin overview:", error.message);
    res.status(500).json({ error: "Could not load rewards overview" });
  }
});

app.get("/api/rewards/admin/settings", requireAdmin, async (req, res) => {
  try {
    res.json({ settings: await rewards.readSettings() });
  } catch (error) {
    console.error("[rewards] Failed to load settings:", error.message);
    res.status(500).json({ error: "Could not load settings" });
  }
});

app.put("/api/rewards/admin/settings", requireAdmin, async (req, res) => {
  const err = rewards.validateSettingsPayload(req.body);
  if (err) return res.status(400).json({ error: err });
  try {
    const settings = await rewards.updateSettings(req.body);
    res.json({ settings });
  } catch (error) {
    console.error("[rewards] Failed to update settings:", error.message);
    res.status(500).json({ error: "Could not update settings" });
  }
});

app.get("/api/rewards/admin/customers", requireAdmin, async (req, res) => {
  try {
    const search = (req.query.search || "").toLowerCase().trim();
    const users = await getAllUsers();
    const accounts = await rewards.readAccounts();
    let rows = accounts.map(a => {
      const u = users.find(x => x.id === a.userId);
      return {
        userId: a.userId,
        name: u ? u.name : "(deleted account)",
        email: u ? u.email : "",
        pointsBalance: a.pointsBalance,
        referralCode: a.referralCode,
        referredBy: a.referredBy,
        qualifyingPurchaseCount: a.qualifyingPurchaseCount,
        createdAt: a.createdAt
      };
    });
    if (search) {
      rows = rows.filter(r => r.name.toLowerCase().includes(search) || r.email.toLowerCase().includes(search));
    }
    res.json({ customers: rows });
  } catch (error) {
    console.error("[rewards] Failed to load admin customers:", error.message);
    res.status(500).json({ error: "Could not load customers" });
  }
});

app.get("/api/rewards/admin/transactions", requireAdmin, async (req, res) => {
  try {
    let txs = await rewards.readTransactions();
    if (req.query.userId) txs = txs.filter(t => t.userId === req.query.userId);
    if (req.query.type) txs = txs.filter(t => t.type === req.query.type);
    res.json({ transactions: txs.slice(0, 500) });
  } catch (error) {
    console.error("[rewards] Failed to load admin transactions:", error.message);
    res.status(500).json({ error: "Could not load transactions" });
  }
});

app.get("/api/rewards/admin/referrals", requireAdmin, async (req, res) => {
  try {
    const users = await getAllUsers();
    const nameOf = id => { const u = users.find(x => x.id === id); return u ? u.name : "(deleted account)"; };
    const referrals = (await rewards.readReferrals())
      .map(r => ({ ...r, referrerName: nameOf(r.referrerUserId), referredName: nameOf(r.referredUserId) }));
    res.json({ referrals });
  } catch (error) {
    console.error("[rewards] Failed to load admin referrals:", error.message);
    res.status(500).json({ error: "Could not load referrals" });
  }
});

app.get("/api/rewards/admin/vouchers", requireAdmin, async (req, res) => {
  try {
    const users = await getAllUsers();
    const nameOf = id => { const u = users.find(x => x.id === id); return u ? u.name : "(deleted account)"; };
    const vouchers = (await rewards.readVouchers())
      .map(v => ({ ...v, customerName: nameOf(v.userId) }));
    res.json({ vouchers });
  } catch (error) {
    console.error("[rewards] Failed to load admin vouchers:", error.message);
    res.status(500).json({ error: "Could not load vouchers" });
  }
});

app.post("/api/rewards/admin/adjust", requireAdmin, async (req, res) => {
  try {
    const { userId, points, reason } = req.body || {};
    const user = await getUserById(userId);
    if (!user) return res.status(400).json({ error: "Unknown customer" });
    // The audit row (who, how many points, why, when) is written in the same DB
    // transaction as the ledger entry — an adjustment without it cannot be saved.
    const result = await rewards.adjustPointsByAdmin(userId, parseInt(points, 10), reason, {
      onRecorded: clubcard.adjustmentAuditHook({
        actor: ADMIN_EMAIL || "admin", ip: req.ip || null,
        reason: typeof reason === "string" ? reason.trim() : ""
      })
    });
    if (result.error) return res.status(400).json({ error: result.error });
    res.status(201).json(result);
  } catch (error) {
    console.error("[rewards] Admin adjust failed:", error.message);
    res.status(500).json({ error: "Could not adjust points" });
  }
});

// ==================== CLUBCARD ====================
// /api/clubcard/me, /api/clubcard/me/history (customer) and
// /api/clubcard/admin/* (admin session required). See clubcard.js.
clubcard.mount(app, { requireAuth, requireAdmin, makeRateLimiter, getUserById });

// ==================== BRAND FLYERS ====================

// Public: the customer-facing carousel fetches its images from here.
app.get("/api/flyers", async (req, res) => {
  try { res.json({ flyers: await flyers.listPublic() }); }
  catch (e) { console.error("[flyers] Failed to load public flyers:", e.message); res.status(500).json({ error: "Could not load flyers" }); }
});

// Admin: upload one or more flyer images in a single request.
app.post("/api/admin/flyers", requireAdmin, (req, res) => {
  flyers.uploadMultiple(req, res, async (err) => {
    if (err) return res.status(400).json({ error: flyerUploadErrorMessage(err) });
    if (!req.files || req.files.length === 0) return res.status(400).json({ error: "No flyer images were uploaded" });
    try {
      const created = await flyers.addFlyers(req.files);
      res.status(201).json({ flyers: created });
    } catch (e) {
      console.error("[flyers] Failed to save uploaded flyers:", e.message);
      if (e.status) return res.status(e.status).json({ error: e.publicMessage || "Could not store the flyer images" });
      res.status(500).json({ error: "Could not save uploaded flyers" });
    }
  });
});

// Admin: list every flyer (including ones the public feed also shows).
app.get("/api/admin/flyers", requireAdmin, async (req, res) => {
  try { res.json({ flyers: await flyers.listAdmin() }); }
  catch (e) { console.error("[flyers] Failed to load admin flyers:", e.message); res.status(500).json({ error: "Could not load flyers" }); }
});

// Admin: replace the image for one existing flyer, keeping its id/position.
app.put("/api/admin/flyers/:id/replace", requireAdmin, (req, res) => {
  flyers.uploadSingle(req, res, async (err) => {
    if (err) return res.status(400).json({ error: flyerUploadErrorMessage(err) });
    if (!req.file) return res.status(400).json({ error: "No replacement image was uploaded" });
    try {
      const result = await flyers.replaceFlyer(req.params.id, req.file);
      if (result.error) return res.status(404).json({ error: result.error });
      res.json(result);
    } catch (e) {
      console.error("[flyers] Failed to replace flyer:", e.message);
      if (e.status) return res.status(e.status).json({ error: e.publicMessage || "Could not store the flyer image" });
      res.status(500).json({ error: "Could not replace flyer" });
    }
  });
});

// Admin: delete a flyer (removes the flyer's database row). Its Cloudinary
// image, if any, is intentionally NOT deleted.
app.delete("/api/admin/flyers/:id", requireAdmin, async (req, res) => {
  try {
    const result = await flyers.deleteFlyer(req.params.id);
    if (result.error) return res.status(404).json({ error: result.error });
    res.json(result);
  } catch (e) { console.error("[flyers] Failed to delete flyer:", e.message); res.status(500).json({ error: "Could not delete flyer" }); }
});

// Admin: reorder flyers — body is the full list of flyer ids in the new order.
app.put("/api/admin/flyers/reorder", requireAdmin, async (req, res) => {
  try {
    const result = await flyers.reorderFlyers((req.body || {}).order);
    if (result.error) return res.status(400).json({ error: result.error });
    res.json(result);
  } catch (e) { console.error("[flyers] Failed to reorder flyers:", e.message); res.status(500).json({ error: "Could not reorder flyers" }); }
});

function flyerUploadErrorMessage(err) {
  if (err && err.code === "LIMIT_FILE_SIZE") return "Each flyer image must be 5MB or smaller";
  if (err && err.code === "LIMIT_FILE_COUNT") return "Upload up to 20 flyer images at a time";
  return (err && err.message) || "Upload failed";
}

// The old JSON-file backup mechanism (backup.js) has been removed: every
// data file it covered (users, orders, products, rewards, notifications,
// password resets, contact messages, flyers) is in Postgres now, and
// Render's free plan has no persistent disk for it to write backups to
// anyway. Back up Postgres itself instead — Neon point-in-time recovery,
// or a scheduled `pg_dump`.

// ==================== CONTACT ====================
// Public — no login required, matching a normal storefront contact form.
// Stored in Postgres (contact_messages table) rather than JSON — Render's
// free plan has no persistent disk, so a JSON file here would lose every
// submission on the next redeploy or spin-down.
app.post("/api/contact", contactRateLimit, async (req, res) => {
  const { name, email: fromEmail, subject, message } = req.body || {};
  const clean = {
    name: typeof name === "string" ? name.trim().slice(0, 120) : "",
    email: typeof fromEmail === "string" ? fromEmail.trim().slice(0, 200) : "",
    subject: typeof subject === "string" ? subject.trim().slice(0, 200) : "",
    message: typeof message === "string" ? message.trim().slice(0, 2000) : ""
  };
  if (!clean.name || !clean.email || !clean.subject || !clean.message) {
    return res.status(400).json({ error: "Please fill in every field" });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean.email)) {
    return res.status(400).json({ error: "Enter a valid email address" });
  }

  const entry = { id: crypto.randomUUID(), ...clean, createdAt: new Date().toISOString() };
  try {
    await db.query(
      `INSERT INTO contact_messages (id, name, email, subject, message, created_at) VALUES ($1,$2,$3,$4,$5,$6)`,
      [entry.id, entry.name, entry.email, entry.subject, entry.message, entry.createdAt]
    );
  } catch (error) {
    console.error("[contact] Failed to save message:", error.message);
    return res.status(500).json({ error: "Could not send your message — please try again" });
  }

  if (CONTACT_INBOX_EMAIL) {
    email.sendMail({
      to: CONTACT_INBOX_EMAIL,
      subject: `[MyShopSwift contact] ${clean.subject}`,
      text: `From: ${clean.name} <${clean.email}>\n\n${clean.message}`,
      html: `<p><strong>From:</strong> ${email.escapeHtml(clean.name)} &lt;${email.escapeHtml(clean.email)}&gt;</p><p>${email.escapeHtml(clean.message).replace(/\n/g, "<br>")}</p>`
    }).catch(() => { /* message is already saved either way — admin can still see it */ });
  }

  res.status(201).json({ ok: true });
});

app.get("/api/health", (req, res) => res.json({ ok: true }));

// Last resort for anything a route did not handle itself (including async rejections, see the
// shim near the top, and unreadable request bodies). JSON in, JSON out; internals never leak.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = Number(err && (err.status || err.statusCode));
  const clientError = status >= 400 && status < 500;
  if (!clientError) console.error(`[server] Unhandled error on ${req.method} ${req.path}:`, err && err.message ? err.message : err);
  res.status(clientError ? status : 500).json({
    error: clientError
      ? (status === 413 ? "That request is too large" : "The request could not be read")
      : "Something went wrong — please try again"
  });
});

app.listen(PORT, () => {
  console.log(`MyShopSwift running at ${PUBLIC_URL}`);
  console.log(`Admin panel at        ${PUBLIC_URL}/admin.html`);
});

