"use strict";

// Clubcard tests. They run against an in-memory fake of the SQL these modules
// issue (tests/helpers/fake-clubcard-db.js), so they prove application logic:
// idempotent card creation, access rules, QR validation, suspension, audit
// atomicity and the rewards-ledger race. Real-PostgreSQL verification steps are
// listed in README.md ("Clubcard").

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");

const createClubcard = require("../clubcard");
const createRewards = require("../rewards");
const { createFakeDb } = require("./helpers/fake-clubcard-db");
const MswQR = require("../public/assets/qr.js");

const {
  luhnValid, generateMembershipNumber, formatMembershipNumber, normaliseMembershipNumber,
  generateQrToken, qrPayloadFor, parseQrPayload
} = createClubcard;

const quietLogger = { error() {}, warn() {}, log() {} };
const mkUsers = n => Array.from({ length: n }, (_, i) => ({
  id: `user-${i + 1}`, name: `Customer ${i + 1}`, email: `c${i + 1}@example.com`, phone: "",
  created_at: new Date(2026, 0, 1 + i)
}));
function setup(userCount = 3) {
  const db = createFakeDb({ users: mkUsers(userCount) });
  const rewards = createRewards(db);
  const clubcard = createClubcard({ db, rewards, adminActor: () => "admin@myshopswift.test", logger: quietLogger });
  clubcard._internals.markReady();
  return { db, rewards, clubcard };
}
const sourceOf = f => fs.readFileSync(path.join(__dirname, "..", f), "utf8");

// ---------------------------------------------------------------- identifiers

test("membership numbers: format, Luhn check digit, uniqueness", () => {
  const seen = new Set();
  for (let i = 0; i < 20000; i++) {
    const n = generateMembershipNumber();
    assert.match(n, /^MSW\d{12}$/);
    assert.ok(luhnValid(n.slice(3)), "check digit must validate");
    seen.add(n);
  }
  assert.equal(seen.size, 20000, "no collisions in 20,000 random numbers");
  assert.equal(formatMembershipNumber("MSW123456789018"), "MSW 1234 5678 9018");
});

test("membership numbers: lookup input is normalised and typos are rejected", () => {
  const n = generateMembershipNumber();
  const digits = n.slice(3);
  for (const variant of [n, n.toLowerCase(), `MSW ${digits.slice(0, 4)} ${digits.slice(4, 8)} ${digits.slice(8)}`, digits, `msw-${digits.slice(0, 6)}-${digits.slice(6)}`])
    assert.equal(normaliseMembershipNumber(variant), n);
  const typo = digits.slice(0, 5) + String((Number(digits[5]) + 1) % 10) + digits.slice(6);
  assert.equal(normaliseMembershipNumber(typo), null, "single mistyped digit fails the check digit");
  for (const bad of ["", "MSW", "12345", "MSW12345678901X", null, undefined, 42, {}, "MSW0000000000000"])
    assert.equal(normaliseMembershipNumber(bad), null);
});

test("QR payload: opaque token only, strict parser", () => {
  const token = generateQrToken();
  assert.match(token, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(new Set(Array.from({ length: 5000 }, generateQrToken)).size, 5000);
  const payload = qrPayloadFor(token);
  assert.equal(payload, `MSW1.${token}`);
  assert.equal(parseQrPayload(payload), token);
  assert.equal(parseQrPayload(`  ${payload}\n`), token, "scanner whitespace is tolerated");
  for (const bad of ["", "MSW1.", `MSW2.${token}`, `msw1.${token}`, `MSW1.${token}x`, `MSW1.${token.slice(1)}`, `${payload}&points=9999`,
    `{"token":"${token}"}`, `MSW1.${token.replace(/.$/, "!")}`, "https://evil.example/?c=" + token, null, undefined, 7, ["x"]])
    assert.equal(parseQrPayload(bad), null, `rejected: ${String(bad).slice(0, 30)}`);
});

// ---------------------------------------------------------------- QR encoder

test("QR encoder: pinned known-answer matrix (this exact matrix was decoded with OpenCV when pinned)", () => {
  const qr = MswQR.encode("MSW1.AbCdEfGhIjKlMnOpQrStUvWxYz012345", { ecc: "M" });
  assert.equal(qr.size, 29);                       // version 3
  assert.equal(qr.version, 3);
  const hash = crypto.createHash("sha256").update(qr.modules.map(r => r.map(b => (b ? 1 : 0)).join("")).join("\n")).digest("hex");
  assert.equal(hash, "09ea19aae91ceff3bf328985ed7fbcc19dc410420c89d9df249f559444160740", "matrix changed — re-verify it still scans, then update the pin");
});

test("QR encoder: finder patterns, timing pattern and size rules", () => {
  for (const ecc of ["L", "M", "Q", "H"]) {
    const qr = MswQR.encode(`MSW1.${"Zq3-_9".repeat(5)}ab`, { ecc });
    assert.equal(qr.size, qr.version * 4 + 17);
    const m = qr.modules;
    for (const [cx, cy] of [[3, 3], [qr.size - 4, 3], [3, qr.size - 4]]) {
      assert.equal(m[cy][cx], true, "finder centre is dark");
      assert.equal(m[cy][cx + 2], false, "finder ring is light");
      assert.equal(m[cy][cx + 3], true, "finder border is dark");
    }
    for (let i = 8; i < qr.size - 8; i++) assert.equal(m[6][i], i % 2 === 0, "timing row alternates");
  }
  assert.throws(() => MswQR.encode("x".repeat(500)), /too long/);
});

// ---------------------------------------------------------------- card creation

test("ensureCard: one card per customer, even under 12 concurrent requests (web + mobile + backfill)", async () => {
  const { db, clubcard } = setup(2);
  const results = await Promise.all(Array.from({ length: 12 }, () => clubcard.ensureCard("user-1")));
  assert.equal(db.state.clubcards.length, 1);
  assert.equal(results.filter(r => r.created).length, 1, "exactly one caller created it");
  assert.equal(new Set(results.map(r => r.card.membershipNumber)).size, 1, "everyone sees the same number");
  assert.equal(new Set(results.map(r => r.card.qrToken)).size, 1);
  const other = await clubcard.ensureCard("user-2");
  assert.notEqual(other.card.membershipNumber, results[0].card.membershipNumber);
});

test("ensureCard: a membership-number collision is retried, never surfaced", async () => {
  const { db, clubcard } = setup(2);
  await clubcard.ensureCard("user-1");
  const taken = Number(db.state.clubcards[0].membership_number.slice(3, 14)); // 11 random digits
  const realRandomInt = crypto.randomInt;
  let calls = 0;
  crypto.randomInt = (...args) => (calls++ < 2 ? taken : realRandomInt(...args));
  try {
    const { card } = await clubcard.ensureCard("user-2");
    assert.notEqual(card.membershipNumber, db.state.clubcards[0].membership_number);
    assert.ok(calls >= 3, "collided twice, then succeeded");
  } finally { crypto.randomInt = realRandomInt; }
});

test("ensureCard: unknown customer is refused by the foreign key, not silently created", async () => {
  const { clubcard } = setup(1);
  await assert.rejects(() => clubcard.ensureCard("ghost"), /foreign key/);
});

test("backfill: every existing customer gets a card; rewards data is untouched; re-running is a no-op", async () => {
  const { db, rewards, clubcard } = setup(6);
  // Two customers already have rewards history and one of them already has a card.
  await rewards.awardPoints({ userId: "user-1", type: "purchase", points: 120, reason: "Order A", refId: "order-a" });
  await rewards.awardPoints({ userId: "user-2", type: "signup", points: 10, reason: "Account registration", refId: "signup:user-2" });
  await clubcard.ensureCard("user-1");
  const before = JSON.stringify({ a: db.state.rewards_accounts, t: db.state.rewards_transactions, v: db.state.rewards_vouchers });
  const cardBefore = { ...db.state.clubcards[0] };

  const dry = await clubcard.backfillMissing({ dryRun: true });
  assert.deepEqual([dry.missing, dry.created], [5, 0]);
  assert.equal(db.state.clubcards.length, 1, "dry run creates nothing");

  const run = await clubcard.backfillMissing({ batchSize: 2 });
  assert.deepEqual([run.missing, run.created, run.failed], [5, 5, 0]);
  assert.equal(db.state.clubcards.length, 6);
  assert.deepEqual(db.state.clubcards.find(c => c.user_id === "user-1"), cardBefore, "existing card untouched");
  assert.equal(JSON.stringify({ a: db.state.rewards_accounts, t: db.state.rewards_transactions, v: db.state.rewards_vouchers }), before, "rewards tables byte-for-byte unchanged");
  assert.equal(db.state.rewards_accounts.find(a => a.user_id === "user-1").points_balance, 120);

  const again = await clubcard.backfillMissing();
  assert.deepEqual([again.missing, again.created], [0, 0]);
  assert.equal(new Set(db.state.clubcards.map(c => c.membership_number)).size, 6);
  assert.equal(new Set(db.state.clubcards.map(c => c.qr_token)).size, 6);
});

test("backfill: three instances racing still yield exactly one card per customer", async () => {
  const { db, clubcard } = setup(40);
  await Promise.all([clubcard.backfillMissing({ batchSize: 7 }), clubcard.backfillMissing({ batchSize: 11 }), clubcard.backfillMissing({ batchSize: 13 })]);
  assert.equal(db.state.clubcards.length, 40);
  assert.equal(new Set(db.state.clubcards.map(c => c.user_id)).size, 40);
});

test("registration creates the Clubcard (website and mobile share this one endpoint) and is wired before the response", () => {
  const server = sourceOf("server.js");
  const register = server.slice(server.indexOf('app.post("/api/auth/register"'), server.indexOf('app.post("/api/auth/login"'));
  const signup = register.indexOf("rewards.awardSignupBonus");
  const card = register.indexOf("clubcard.ensureCard(user.id)");
  const session = register.indexOf("createSession(user.id)");
  assert.ok(signup > 0 && card > signup && session > card, "ensureCard runs after the signup bonus and before the session/response");
  assert.match(register, /catch \(e\) \{\s*console\.error\("\[clubcard\] card creation at registration failed/, "a card failure can never block signup");
});

// ---------------------------------------------------------------- HTTP surface

async function startApi(ctx) {
  const { clubcard, db } = ctx;
  const users = db.state.users;
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = users.find(u => u.id === req.headers["x-user"]) || null;
    req.isAdmin = req.headers["x-admin"] === "1";
    next();
  });
  clubcard.mount(app, {
    requireAuth: (req, res, next) => (req.user ? next() : res.status(401).json({ error: "Please log in first" })),
    requireAdmin: (req, res, next) => (req.isAdmin ? next() : res.status(401).json({ error: "Admin login required" })),
    makeRateLimiter: () => (req, res, next) => next(),
    getUserById: async id => users.find(u => u.id === id) || null
  });
  const server = await new Promise(resolve => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, { user, admin, body } = {}) => {
    const res = await fetch(base + url, {
      method, headers: { "Content-Type": "application/json", ...(user ? { "x-user": user } : {}), ...(admin ? { "x-admin": "1" } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: res.status, cache: res.headers.get("cache-control"), json: await res.json() };
  };
  return { call, close: () => new Promise(r => server.close(r)) };
}

test("customer API: login required; sees only their own card; same card on every client; never cached", async () => {
  const ctx = setup(3);
  const api = await startApi(ctx);
  try {
    assert.equal((await api.call("GET", "/api/clubcard/me")).status, 401);
    assert.equal((await api.call("GET", "/api/clubcard/me/history")).status, 401);

    const web = await api.call("GET", "/api/clubcard/me", { user: "user-1" });
    const mobile = await api.call("GET", "/api/clubcard/me", { user: "user-1" }); // same account, other client
    assert.equal(web.status, 200);
    assert.equal(web.cache, "no-store");
    assert.equal(web.json.card.membershipNumber, mobile.json.card.membershipNumber, "web and mobile show the SAME card");
    assert.equal(web.json.card.qrPayload, mobile.json.card.qrPayload);
    assert.equal(web.json.card.holderName, "Customer 1");
    assert.equal(ctx.db.state.clubcards.length, 1, "no second card was created");
    assert.equal(web.json.card.qrPayload, `MSW1.${ctx.db.state.clubcards[0].qr_token}`);
    assert.doesNotMatch(web.json.card.qrPayload, /Customer|example\.com|user-1/, "QR carries no personal data or ids");

    const other = await api.call("GET", "/api/clubcard/me", { user: "user-2" });
    assert.notEqual(other.json.card.membershipNumber, web.json.card.membershipNumber);

    // There is no parameter a customer could change to read someone else's card.
    for (const url of ["/api/clubcard/me?userId=user-2", "/api/clubcard/me?id=user-2", "/api/clubcard/me/history?userId=user-2"]) {
      const r = await api.call("GET", url, { user: "user-1" });
      assert.equal(r.status, 200);
      if (r.json.card) assert.equal(r.json.card.holderName, "Customer 1");
    }
    // Customers cannot reach any admin route.
    for (const [m, u, b] of [["GET", "/api/clubcard/admin/members"], ["GET", "/api/clubcard/admin/members/user-2"],
      ["POST", "/api/clubcard/admin/members/user-2/status", { status: "suspended", reason: "x" }],
      ["POST", "/api/clubcard/admin/members/user-2/regenerate-qr", {}], ["POST", "/api/clubcard/admin/scan", { payload: web.json.card.qrPayload }]])
      assert.equal((await api.call(m, u, { user: "user-1", body: b })).status, 401, `${m} ${u}`);
  } finally { await api.close(); }
});

test("sync: points earned, spent and adjusted show up on the card immediately; one ledger, no copy", async () => {
  const ctx = setup(2);
  const api = await startApi(ctx);
  try {
    await ctx.rewards.awardPoints({ userId: "user-1", type: "signup", points: 10, reason: "Account registration", refId: "signup:user-1" });
    let me = await api.call("GET", "/api/clubcard/me", { user: "user-1" });
    assert.equal(me.json.card.points, 10);

    await ctx.rewards.awardPoints({ userId: "user-1", type: "purchase", points: 100, reason: "Order abc12345", orderId: "abc", refId: "abc" }); // "purchase on the website"
    me = await api.call("GET", "/api/clubcard/me", { user: "user-1" });
    assert.equal(me.json.card.points, 110);
    const admin = await api.call("GET", "/api/clubcard/admin/members/user-1", { admin: true });
    assert.equal(admin.json.member.points, 110, "admin sees the same balance");

    await ctx.rewards.awardPoints({ userId: "user-1", type: "payment", points: -40, reason: "Used as payment for order xyz", refId: "payment:xyz" }); // "spent on mobile"
    me = await api.call("GET", "/api/clubcard/me", { user: "user-1" });
    assert.equal(me.json.card.points, 70);
    assert.deepEqual([me.json.summary.earned, me.json.summary.redeemed], [110, 40]);
    assert.equal(me.json.summary.redeemableValue, 7);

    const hist = await api.call("GET", "/api/clubcard/me/history?limit=2", { user: "user-1" });
    assert.equal(hist.json.transactions.length, 2);
    assert.equal(hist.json.hasMore, true);
    assert.equal(hist.json.transactions[0].points, -40, "newest first");
    assert.equal(ctx.db.state.clubcards.some(c => "points" in c || "points_balance" in c), false, "clubcards table holds no balance");

    const fresh = await api.call("GET", "/api/clubcard/me", { user: "user-2" });
    assert.equal(fresh.json.card.points, 0, "no rewards account yet: shows 0 without inventing one");
    assert.equal(ctx.db.state.rewards_accounts.some(a => a.user_id === "user-2"), false);
  } finally { await api.close(); }
});

test("staff scan: valid card, suspended card, unknown/malformed payloads, typed number", async () => {
  const ctx = setup(2);
  const api = await startApi(ctx);
  try {
    await ctx.rewards.awardPoints({ userId: "user-1", type: "purchase", points: 55, reason: "Order a", refId: "a" });
    const me = (await api.call("GET", "/api/clubcard/me", { user: "user-1" })).json.card;

    const ok = await api.call("POST", "/api/clubcard/admin/scan", { admin: true, body: { payload: me.qrPayload } });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.valid, true);
    assert.deepEqual([ok.json.member.name, ok.json.member.points, ok.json.member.membershipNumber], ["Customer 1", 55, me.membershipNumber]);

    const byNumber = await api.call("POST", "/api/clubcard/admin/scan", { admin: true, body: { membershipNumber: me.membershipNumberDisplay } });
    assert.equal(byNumber.json.member.userId, "user-1");

    // A forged QR (right shape, wrong token), an edited QR, and garbage all get the SAME generic 404.
    const forged = `MSW1.${generateQrToken()}`;
    const answers = [];
    for (const body of [{ payload: forged }, { payload: me.qrPayload + "&points=9999" }, { payload: "hello" }, { payload: "" }, {}, { membershipNumber: "MSW000000000000" }, { membershipNumber: "123" }])
      answers.push(await api.call("POST", "/api/clubcard/admin/scan", { admin: true, body }));
    for (const a of answers) { assert.equal(a.status, 404); assert.deepEqual(a.json, answers[0].json, "no oracle: identical response for every failure"); }

    // Suspend -> scan reports it, card view hides the QR.
    const sus = await api.call("POST", "/api/clubcard/admin/members/user-1/status", { admin: true, body: { status: "suspended", reason: "Reported lost" } });
    assert.equal(sus.status, 200);
    const scanSus = await api.call("POST", "/api/clubcard/admin/scan", { admin: true, body: { payload: me.qrPayload } });
    assert.equal(scanSus.status, 200);
    assert.deepEqual([scanSus.json.valid, scanSus.json.reason, scanSus.json.member.status], [false, "suspended", "suspended"]);
    const suspendedView = (await api.call("GET", "/api/clubcard/me", { user: "user-1" })).json.card;
    assert.equal(suspendedView.status, "suspended");
    assert.equal(suspendedView.qrPayload, null);
    assert.equal(suspendedView.points, 55, "balance preserved while suspended");
    assert.equal(await ctx.clubcard.isSuspended("user-1"), true);
    assert.equal(await ctx.clubcard.isSuspended("user-2"), false);

    // Reactivate -> works again with the same QR.
    await api.call("POST", "/api/clubcard/admin/members/user-1/status", { admin: true, body: { status: "active" } });
    assert.equal((await api.call("POST", "/api/clubcard/admin/scan", { admin: true, body: { payload: me.qrPayload } })).json.valid, true);
  } finally { await api.close(); }
});

test("admin: suspend needs a reason, only valid statuses, every action is audited with who/what/why/when", async () => {
  const ctx = setup(2);
  const api = await startApi(ctx);
  try {
    await ctx.clubcard.ensureCard("user-1");
    const noReason = await api.call("POST", "/api/clubcard/admin/members/user-1/status", { admin: true, body: { status: "suspended" } });
    assert.equal(noReason.status, 400);
    assert.equal((await api.call("POST", "/api/clubcard/admin/members/user-1/status", { admin: true, body: { status: "deleted", reason: "x" } })).status, 400);
    assert.equal((await api.call("POST", "/api/clubcard/admin/members/nobody/status", { admin: true, body: { status: "active" } })).status, 404);
    assert.equal(ctx.db.state.clubcard_audit_log.length, 0, "failed attempts leave no half-written state");

    await api.call("POST", "/api/clubcard/admin/members/user-1/status", { admin: true, body: { status: "suspended", reason: "Fraud review" } });
    const repeat = await api.call("POST", "/api/clubcard/admin/members/user-1/status", { admin: true, body: { status: "suspended", reason: "again" } });
    assert.equal(repeat.json.unchanged, true);
    await api.call("POST", "/api/clubcard/admin/members/user-1/status", { admin: true, body: { status: "active" } });

    const detail = await api.call("GET", "/api/clubcard/admin/members/user-1", { admin: true });
    const actions = detail.json.audit.map(a => a.action);
    assert.deepEqual(actions.slice().reverse(), ["suspend", "reactivate"]);
    const suspend = detail.json.audit.find(a => a.action === "suspend");
    assert.equal(suspend.actor, "admin@myshopswift.test");
    assert.equal(suspend.reason, "Fraud review");
    assert.ok(!Number.isNaN(Date.parse(suspend.createdAt)));
    assert.equal(ctx.db.state.users.length, 2, "customer account untouched");
    assert.equal(ctx.db.state.clubcards.length, 1, "suspension never deletes the card");
  } finally { await api.close(); }
});

test("admin: re-issuing the QR kills the old one, keeps the number, and is audited", async () => {
  const ctx = setup(1);
  const api = await startApi(ctx);
  try {
    const before = (await api.call("GET", "/api/clubcard/me", { user: "user-1" })).json.card;
    const reissue = await api.call("POST", "/api/clubcard/admin/members/user-1/regenerate-qr", { admin: true, body: { reason: "Screenshot shared" } });
    assert.equal(reissue.status, 200);
    assert.equal(reissue.json.qrVersion, 2);
    assert.notEqual(reissue.json.qrPayload, before.qrPayload);
    assert.equal((await api.call("POST", "/api/clubcard/admin/scan", { admin: true, body: { payload: before.qrPayload } })).status, 404, "old QR no longer valid");
    assert.equal((await api.call("POST", "/api/clubcard/admin/scan", { admin: true, body: { payload: reissue.json.qrPayload } })).json.valid, true);
    const after = (await api.call("GET", "/api/clubcard/me", { user: "user-1" })).json.card;
    assert.equal(after.membershipNumber, before.membershipNumber);
    assert.equal(ctx.db.state.clubcard_audit_log.find(a => a.action === "qr_reissued").reason, "Screenshot shared");
  } finally { await api.close(); }
});

test("admin scans and lookups are logged", async () => {
  const ctx = setup(1);
  const api = await startApi(ctx);
  try {
    const me = (await api.call("GET", "/api/clubcard/me", { user: "user-1" })).json.card;
    await api.call("POST", "/api/clubcard/admin/scan", { admin: true, body: { payload: me.qrPayload } });
    await api.call("POST", "/api/clubcard/admin/scan", { admin: true, body: { membershipNumber: me.membershipNumber } });
    assert.deepEqual(ctx.db.state.clubcard_audit_log.map(a => a.action), ["scan", "lookup"]);
    assert.ok(ctx.db.state.clubcard_audit_log.every(a => a.actor === "admin@myshopswift.test"));
  } finally { await api.close(); }
});

test("admin member search: name, email and membership number are searched; wildcards are escaped; limits clamped", async () => {
  const ctx = setup(1);
  const number = generateMembershipNumber();
  await ctx.clubcard._internals.listMembers({ q: "O'Brien 100%_", limit: 5000, offset: -3 });
  await ctx.clubcard._internals.listMembers({ q: number.toLowerCase() });
  await ctx.clubcard._internals.listMembers({ q: "msw 1234 5678" });
  await ctx.clubcard._internals.listMembers({ q: "x", status: "suspended" });
  const lists = ctx.db.log.filter(l => l.sql.startsWith("SELECT c.*, u.name"));
  assert.match(lists[0].sql, /LOWER\(u\.name\) LIKE \$1 ESCAPE '\\' OR LOWER\(u\.email\) LIKE \$1/);
  assert.equal(lists[0].params[0], "%o'brien 100\\%\\_%", "% and _ typed by an admin are literal");
  assert.match(lists[0].sql, /LIMIT 100 OFFSET 0/);
  assert.match(lists[1].sql, /c\.membership_number = \$2/);
  assert.equal(lists[1].params[1], number, "valid number normalised to canonical form");
  assert.match(lists[2].sql, /c\.membership_number LIKE \$2/, "partial number searches by digits");
  assert.equal(lists[2].params[1], "%12345678%");
  assert.match(lists[3].sql, /c\.status = \$2/);
  assert.ok(lists.every(l => !/o'brien|suspended/i.test(l.sql)), "user input is always a bound parameter, never SQL text");
});

test("if the Clubcard tables are unavailable: customer API answers 503, but checkout/redeem checks fail OPEN", async () => {
  const ctx = setup(1);
  const api = await startApi({ ...ctx, clubcard: createClubcard({ db: ctx.db, rewards: ctx.rewards, logger: quietLogger }) }); // schema not marked ready
  try {
    assert.equal((await api.call("GET", "/api/clubcard/me", { user: "user-1" })).status, 503);
  } finally { await api.close(); }
  ctx.db.breakClubcardTables();
  assert.equal(await ctx.clubcard.isSuspended("user-1"), false, "a Clubcard fault must never block an order");
});

// ---------------------------------------------------------------- rewards integrity

test("ledger: two concurrent awards for the SAME purchase credit the customer once", async () => {
  const { db, rewards } = setup(1);
  await rewards.awardPoints({ userId: "user-1", type: "signup", points: 10, reason: "Account registration", refId: "signup:user-1" }); // account exists
  const results = await Promise.all(Array.from({ length: 8 }, () =>
    rewards.awardPoints({ userId: "user-1", type: "purchase", points: 25, reason: "Order 1", orderId: "o1", refId: "o1" })));
  assert.equal(results.filter(r => r && !r.error).length, 1, "exactly one award wins");
  assert.equal(db.state.rewards_transactions.filter(t => t.type === "purchase").length, 1);
  assert.equal(db.state.rewards_accounts[0].points_balance, 35);
});

test("ledger: concurrent awards with different refs all land and the balance is the exact sum", async () => {
  const { db, rewards } = setup(1);
  await rewards.awardPoints({ userId: "user-1", type: "signup", points: 10, reason: "x", refId: "signup:user-1" });
  await Promise.all(Array.from({ length: 20 }, (_, i) => rewards.awardPoints({ userId: "user-1", type: "purchase", points: 3, reason: "Order", orderId: `o${i}`, refId: `o${i}` })));
  assert.equal(db.state.rewards_accounts[0].points_balance, 10 + 60);
  assert.equal(db.state.rewards_transactions.at(-1).balance_after, 70, "running balance in the ledger is consistent");
});

test("ledger: concurrent spends can never take the balance below zero", async () => {
  const { db, rewards } = setup(1);
  await rewards.awardPoints({ userId: "user-1", type: "purchase", points: 100, reason: "x", refId: "seed" });
  const spends = await Promise.all([1, 2, 3, 4].map(i => rewards.awardPoints({ userId: "user-1", type: "payment", points: -60, reason: "Pay", refId: `payment:o${i}` })));
  assert.equal(spends.filter(r => r && !r.error).length, 1);
  assert.equal(spends.filter(r => r && r.error === "insufficient_points").length, 3);
  assert.equal(db.state.rewards_accounts[0].points_balance, 40);
});

test("manual adjustment: ledger entry and audit row are written together (who, how many, why, when)", async () => {
  const { db, rewards, clubcard } = setup(1);
  await clubcard.ensureCard("user-1");
  await rewards.awardPoints({ userId: "user-1", type: "purchase", points: 30, reason: "x", refId: "p" });
  const result = await rewards.adjustPointsByAdmin("user-1", 50, "Goodwill after late delivery", {
    onRecorded: clubcard.adjustmentAuditHook({ actor: "admin@myshopswift.test", ip: "203.0.113.7", reason: "Goodwill after late delivery" })
  });
  assert.equal(result.transaction.points, 50);
  assert.equal(db.state.rewards_accounts[0].points_balance, 80);
  const audit = db.state.clubcard_audit_log.at(-1);
  assert.deepEqual([audit.action, audit.actor, audit.points, audit.reason, audit.user_id], ["points_adjustment", "admin@myshopswift.test", 50, "Goodwill after late delivery", "user-1"]);
  assert.equal(audit.ref_transaction_id, result.transaction.id, "audit row points at the exact ledger entry");
  assert.ok(audit.created_at instanceof Date);
  assert.equal(audit.clubcard_id, db.state.clubcards[0].id);
});

test("manual adjustment: if the audit row cannot be written, the points are NOT applied", async () => {
  const { db, rewards } = setup(1);
  await rewards.awardPoints({ userId: "user-1", type: "purchase", points: 30, reason: "x", refId: "p" });
  const txCount = db.state.rewards_transactions.length;
  await assert.rejects(() => rewards.adjustPointsByAdmin("user-1", 50, "Test", { onRecorded: async () => { throw new Error("audit table missing"); } }), /audit table missing/);
  assert.equal(db.state.rewards_accounts[0].points_balance, 30, "balance unchanged");
  assert.equal(db.state.rewards_transactions.length, txCount, "no orphan ledger row");
});

test("adjustments without a hook still behave as before (existing callers unaffected)", async () => {
  const { db, rewards } = setup(1);
  await rewards.awardPoints({ userId: "user-1", type: "purchase", points: 30, reason: "x", refId: "p" });
  assert.equal((await rewards.adjustPointsByAdmin("user-1", -10, "Correction")).transaction.points, -10);
  assert.equal((await rewards.adjustPointsByAdmin("user-1", -500, "Too much")).error, "This adjustment would take the customer below zero points");
  assert.equal(db.state.rewards_accounts[0].points_balance, 20);
});

// ---------------------------------------------------------------- wiring regressions

test("server wiring: suspended cards cannot redeem or spend points; admin adjustments are audited; routes are mounted", () => {
  const server = sourceOf("server.js");
  assert.match(server, /clubcard\.mount\(app, \{ requireAuth, requireAdmin, makeRateLimiter, getUserById \}\)/);
  const redeem = server.slice(server.indexOf('app.post("/api/rewards/redeem"'), server.indexOf("// ---- admin ----"));
  assert.match(redeem, /clubcard\.isSuspended\(req\.user\.id\)[\s\S]*403[\s\S]*rewards\.redeemPoints/);
  const orders = server.slice(server.indexOf('app.post("/api/orders", requireAuth'));
  assert.match(orders.slice(0, orders.indexOf("let amountDue")), /clubcard\.isSuspended\(req\.user\.id\)[\s\S]*403[\s\S]*parseInt\(pointsToUse, 10\)/);
  const adjust = server.slice(server.indexOf('app.post("/api/rewards/admin/adjust"'), server.indexOf("// ==================== CLUBCARD"));
  assert.match(adjust, /onRecorded: clubcard\.adjustmentAuditHook/);
  assert.match(server, /clubcard\.ensureSchema\(\)[\s\S]*clubcard\.backfillMissing\(\)/);
});
