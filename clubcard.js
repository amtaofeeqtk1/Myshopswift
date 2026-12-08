// MyShopSwift — Clubcard (digital loyalty membership card)
//
// The Clubcard is an IDENTITY layer on top of the existing rewards system. It
// owns exactly one thing: the membership record (membership number, opaque QR
// token, status). It never stores or computes points. Every balance, history
// line, voucher and total shown on a Clubcard is read live from the existing
// rewards_* tables (rewards.js stays the single source of truth), so the
// website, the mobile app and the admin panel can never disagree.
//
// Design rules, in the same spirit as rewards.js:
//   * One card per customer: clubcards.user_id is UNIQUE, and creation is an
//     INSERT ... ON CONFLICT DO NOTHING, so web, mobile, the startup backfill
//     and a lazy first-view can all race safely.
//   * Nothing here trusts the client. Customer routes only ever act on
//     req.user.id (there is no :userId parameter a customer could change).
//     Every admin route sits behind the existing requireAdmin guard.
//   * The QR code carries only "MSW1.<random token>". No name, no balance, no
//     session. The token is meaningless until the backend looks it up, and only
//     an authenticated admin can do that lookup.
//   * Staff/admin actions (suspend, reactivate, QR re-issue, scans, manual point
//     adjustments) are written to clubcard_audit_log.

const crypto = require("crypto");

const MEMBERSHIP_PREFIX = "MSW";
const QR_PREFIX = "MSW1.";
const QR_PAYLOAD_RE = /^MSW1\.[A-Za-z0-9_-]{32}$/;
const STATUSES = ["active", "suspended"];
const SCHEMA_LOCK_KEY = 727_001; // arbitrary constant for pg advisory locks

// ---------- pure helpers (exported for tests) ----------

// Luhn check digit over a string of digits (catches mistyped membership numbers).
function luhnCheckDigit(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 0) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return String((10 - (sum % 10)) % 10);
}
function luhnValid(digits) {
  return /^\d{2,}$/.test(digits) && luhnCheckDigit(digits.slice(0, -1)) === digits.slice(-1);
}

// "MSW" + 11 random digits + 1 Luhn check digit (12 digits in total). Random, not
// sequential, so one number reveals nothing about how many members exist.
function generateMembershipNumber(randomInt = crypto.randomInt) {
  const body = String(randomInt(0, 100_000_000_000)).padStart(11, "0");
  return MEMBERSHIP_PREFIX + body + luhnCheckDigit(body);
}
function formatMembershipNumber(number) {
  const m = /^MSW(\d{4})(\d{4})(\d{4})$/.exec(String(number || ""));
  return m ? `${MEMBERSHIP_PREFIX} ${m[1]} ${m[2]} ${m[3]}` : String(number || "");
}
// Accepts "msw 1234-5678-9012", "123456789012", etc. Returns canonical or null.
function normaliseMembershipNumber(input) {
  if (typeof input !== "string") return null;
  const cleaned = input.toUpperCase().replace(/[\s-]/g, "");
  const digits = cleaned.startsWith(MEMBERSHIP_PREFIX) ? cleaned.slice(3) : cleaned;
  if (!/^\d{12}$/.test(digits) || !luhnValid(digits)) return null;
  return MEMBERSHIP_PREFIX + digits;
}

function generateQrToken(randomBytes = crypto.randomBytes) {
  return randomBytes(24).toString("base64url"); // 192 bits -> 32 URL-safe chars
}
function qrPayloadFor(token) { return QR_PREFIX + token; }
// Returns the token for a well-formed payload, otherwise null.
function parseQrPayload(payload) {
  if (typeof payload !== "string") return null;
  const trimmed = payload.trim();
  return QR_PAYLOAD_RE.test(trimmed) ? trimmed.slice(QR_PREFIX.length) : null;
}

const iso = v => (v instanceof Date ? v.toISOString() : v || null);
const likeEscape = s => s.replace(/[\\%_]/g, c => "\\" + c);

function rowToCard(row) {
  return {
    id: row.id,
    userId: row.user_id,
    membershipNumber: row.membership_number,
    qrToken: row.qr_token,
    qrVersion: Number(row.qr_version) || 1,
    status: row.status,
    statusReason: row.status_reason || null,
    suspendedAt: iso(row.suspended_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at)
  };
}

module.exports = function createClubcard({ db, rewards, adminActor = () => process.env.ADMIN_EMAIL || "admin", logger = console }) {
  let schemaReady = false;

  async function withTransaction(fn) {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch (e) { /* connection already gone */ }
      throw error;
    } finally {
      client.release();
    }
  }

  // ---------- schema (idempotent; safe to run on every start) ----------
  // The user-id column type is copied from users.id so the foreign key works
  // whether that column is uuid or text in your database.
  async function ensureSchema() {
    try {
      const t = await db.query(
        `SELECT data_type FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'users' AND column_name = 'id'`
      );
      const idType = t.rows.length && t.rows[0].data_type === "uuid" ? "uuid" : "text";

      await db.query(`CREATE TABLE IF NOT EXISTS clubcards (
        id uuid PRIMARY KEY,
        user_id ${idType} NOT NULL UNIQUE REFERENCES users(id),
        membership_number text NOT NULL UNIQUE,
        qr_token text NOT NULL UNIQUE,
        qr_version integer NOT NULL DEFAULT 1,
        status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
        status_reason text,
        suspended_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
      await db.query(`CREATE INDEX IF NOT EXISTS clubcards_status_idx ON clubcards (status)`);
      await db.query(`CREATE INDEX IF NOT EXISTS clubcards_created_idx ON clubcards (created_at DESC)`);

      // Audit trail: deliberately no foreign keys, so history survives any
      // later clean-up of customers or cards.
      await db.query(`CREATE TABLE IF NOT EXISTS clubcard_audit_log (
        id uuid PRIMARY KEY,
        user_id ${idType},
        clubcard_id uuid,
        action text NOT NULL,
        actor text NOT NULL,
        points integer,
        reason text,
        ref_transaction_id text,
        ip text,
        created_at timestamptz NOT NULL DEFAULT now()
      )`);
      await db.query(`CREATE INDEX IF NOT EXISTS clubcard_audit_user_idx ON clubcard_audit_log (user_id, created_at DESC)`);
      await db.query(`CREATE INDEX IF NOT EXISTS clubcard_audit_created_idx ON clubcard_audit_log (created_at DESC)`);
      schemaReady = true;
    } catch (error) {
      logger.error("[clubcard] Schema setup failed — Clubcard endpoints will return 503 until fixed:", error.message);
      return { ok: false, error: error.message };
    }

    // Backstop for the ledger's "never award the same purchase twice" rule. The
    // code in rewards.js already de-duplicates inside a locked transaction; this
    // index makes the database itself refuse a duplicate. Best effort: if old
    // data already contains duplicates the index is skipped and logged.
    try {
      await db.query(
        `CREATE UNIQUE INDEX IF NOT EXISTS rewards_transactions_type_ref_uniq
           ON rewards_transactions (type, ref_id) WHERE ref_id IS NOT NULL`
      );
    } catch (error) {
      logger.warn("[clubcard] Could not add unique ledger index (existing duplicate type/ref_id rows?):", error.message);
    }
    return { ok: true };
  }

  // ---------- card creation ----------
  async function getCardByUserId(userId) {
    const r = await db.query(`SELECT * FROM clubcards WHERE user_id = $1`, [userId]);
    return r.rows.length ? rowToCard(r.rows[0]) : null;
  }

  // Idempotent: returns the customer's existing card or creates exactly one.
  async function ensureCard(userId) {
    const existing = await getCardByUserId(userId);
    if (existing) return { card: existing, created: false };

    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        const inserted = await db.query(
          `INSERT INTO clubcards (id, user_id, membership_number, qr_token, qr_version, status, created_at, updated_at)
           VALUES ($1, $2, $3, $4, 1, 'active', now(), now())
           ON CONFLICT (user_id) DO NOTHING
           RETURNING *`,
          [crypto.randomUUID(), userId, generateMembershipNumber(), generateQrToken()]
        );
        if (inserted.rows.length) return { card: rowToCard(inserted.rows[0]), created: true };
        // Conflict on user_id: another request created it first.
        const again = await getCardByUserId(userId);
        if (again) return { card: again, created: false };
      } catch (error) {
        if (error.code !== "23505") throw error;
        // 23505 here means the random membership number or token collided with
        // another card (astronomically unlikely) — or a racing insert won.
        const again = await getCardByUserId(userId);
        if (again) return { card: again, created: false };
      }
    }
    throw new Error("Could not allocate a unique Clubcard number");
  }

  // Gives every existing customer without a card one. Never touches rewards
  // tables, so balances and history are untouched. Safe to run repeatedly.
  async function backfillMissing({ batchSize = 200, dryRun = false } = {}) {
    const stats = { missing: 0, created: 0, failed: 0 };
    const count = await db.query(
      `SELECT COUNT(*)::int AS n FROM users u LEFT JOIN clubcards c ON c.user_id = u.id WHERE c.id IS NULL`
    );
    stats.missing = count.rows[0].n;
    if (dryRun || stats.missing === 0) return stats;

    let lockClient = null;
    try {
      if (typeof db.connect === "function") {
        lockClient = await db.connect();
        const lock = await lockClient.query(`SELECT pg_try_advisory_lock($1) AS ok`, [SCHEMA_LOCK_KEY]);
        if (lock.rows[0] && lock.rows[0].ok === false) { lockClient.release(); lockClient = null; stats.skipped = "another instance is already running the backfill"; return stats; }
      }
      const failedIds = new Set();
      for (;;) {
        const batch = await db.query(
          `SELECT u.id FROM users u LEFT JOIN clubcards c ON c.user_id = u.id
            WHERE c.id IS NULL ORDER BY u.created_at, u.id LIMIT $1`,
          [batchSize + failedIds.size]
        );
        const todo = batch.rows.map(r => r.id).filter(id => !failedIds.has(id)).slice(0, batchSize);
        if (!todo.length) break;
        for (const id of todo) {
          try {
            const { created } = await ensureCard(id);
            if (created) stats.created++;
          } catch (error) {
            stats.failed++; failedIds.add(id);
            logger.error("[clubcard] Backfill failed for one customer:", error.message);
          }
        }
      }
    } finally {
      if (lockClient) {
        try { await lockClient.query(`SELECT pg_advisory_unlock($1)`, [SCHEMA_LOCK_KEY]); } catch (e) { /* ignore */ }
        lockClient.release();
      }
    }
    return stats;
  }

  // Fail-open check used by the existing checkout/redeem routes: a Clubcard
  // problem must never stop the shop from taking an order.
  async function isSuspended(userId) {
    try {
      const r = await db.query(`SELECT status FROM clubcards WHERE user_id = $1`, [userId]);
      return r.rows.length > 0 && r.rows[0].status === "suspended";
    } catch (error) {
      logger.error("[clubcard] Suspension check failed (allowing):", error.message);
      return false;
    }
  }

  // ---------- reads (all balances come from the rewards tables) ----------
  async function balanceFor(userId) {
    const account = await rewards.getAccount(userId);
    return account ? account.pointsBalance : 0;
  }

  function cardView(card, holderName, points) {
    const active = card.status === "active";
    return {
      membershipNumber: card.membershipNumber,
      membershipNumberDisplay: formatMembershipNumber(card.membershipNumber),
      status: card.status,
      statusReason: active ? null : card.statusReason,
      holderName,
      memberSince: card.createdAt,
      points,
      // A suspended card shows no QR, so it can't be presented at all.
      qrPayload: active ? qrPayloadFor(card.qrToken) : null
    };
  }

  async function customerSummary(userId) {
    const [totals, vouchers, settings] = await Promise.all([
      db.query(
        `SELECT
           COALESCE(SUM(points) FILTER (WHERE points > 0 AND type NOT IN ('payment_reversal','redemption_reversal','reversal')), 0) AS earned,
           COALESCE(-SUM(points) FILTER (WHERE type IN ('redemption','payment','payment_reversal','redemption_reversal')), 0) AS redeemed
         FROM rewards_transactions WHERE user_id = $1`, [userId]),
      db.query(`SELECT code, points_used, value, status, created_at, redeemed_at FROM rewards_vouchers WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`, [userId]),
      rewards.readSettings()
    ]);
    return {
      earned: Number(totals.rows[0].earned) || 0,
      redeemed: Number(totals.rows[0].redeemed) || 0,
      voucherPointsPerPound: settings.voucherPointsPerPound,
      vouchers: vouchers.rows.map(v => ({
        code: v.code, pointsUsed: Number(v.points_used), value: Number(v.value), status: v.status,
        createdAt: iso(v.created_at), redeemedAt: iso(v.redeemed_at)
      }))
    };
  }

  async function historyFor(userId, limit, offset) {
    const r = await db.query(
      `SELECT id, points, type, reason, order_id, balance_after, created_at
         FROM rewards_transactions WHERE user_id = $1
        ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`,
      [userId, limit + 1, offset]
    );
    const rows = r.rows.slice(0, limit).map(t => ({
      id: t.id, points: Number(t.points), type: t.type,
      reason: String(t.reason || "").replace(/(order)\s+#/gi, "$1 "),
      orderId: t.order_id, balanceAfter: Number(t.balance_after), createdAt: iso(t.created_at)
    }));
    return { transactions: rows, hasMore: r.rows.length > limit };
  }

  // ---------- audit ----------
  async function logAudit(q, { userId, cardId = null, action, actor, points = null, reason = null, refTransactionId = null, ip = null }) {
    await q.query(
      `INSERT INTO clubcard_audit_log (id, user_id, clubcard_id, action, actor, points, reason, ref_transaction_id, ip, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now())`,
      [crypto.randomUUID(), userId, cardId, action, actor, points, reason, refTransactionId, ip]
    );
  }

  // Hook for rewards.adjustPointsByAdmin: runs INSIDE the same DB transaction as
  // the ledger entry, so an adjustment can never be saved without its audit row
  // (and vice versa).
  function adjustmentAuditHook({ actor, ip, reason }) {
    return async (client, tx) => {
      const card = await client.query(`SELECT id FROM clubcards WHERE user_id = $1`, [tx.userId]);
      await logAudit(client, {
        userId: tx.userId, cardId: card.rows.length ? card.rows[0].id : null,
        action: "points_adjustment", actor, points: tx.points, reason, refTransactionId: tx.id, ip
      });
    };
  }

  async function auditFor(userId, limit = 50) {
    const r = await db.query(
      `SELECT id, action, actor, points, reason, ref_transaction_id, created_at
         FROM clubcard_audit_log WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`, [userId, limit]);
    return r.rows.map(a => ({
      id: a.id, action: a.action, actor: a.actor, points: a.points == null ? null : Number(a.points),
      reason: a.reason, refTransactionId: a.ref_transaction_id, createdAt: iso(a.created_at)
    }));
  }

  // ---------- admin operations ----------
  async function memberRow(whereSql, params) {
    const r = await db.query(
      `SELECT c.*, u.name AS user_name, u.email AS user_email, COALESCE(a.points_balance, 0) AS points_balance
         FROM clubcards c
         JOIN users u ON u.id = c.user_id
         LEFT JOIN rewards_accounts a ON a.user_id::text = c.user_id::text
        WHERE ${whereSql}`, params);
    if (!r.rows.length) return null;
    const row = r.rows[0];
    return { card: rowToCard(row), name: row.user_name, email: row.user_email, points: Number(row.points_balance) };
  }
  const memberByUserId = userId => memberRow(`c.user_id = $1`, [userId]);

  async function listMembers({ q = "", status = "", limit = 25, offset = 0 } = {}) {
    const where = [], params = [];
    const term = String(q || "").trim().slice(0, 100);
    if (term) {
      const number = normaliseMembershipNumber(term);
      const digits = term.replace(/\D/g, "");
      const like = `%${likeEscape(term.toLowerCase())}%`;
      params.push(like);
      let clause = `(LOWER(u.name) LIKE $${params.length} ESCAPE '\\' OR LOWER(u.email) LIKE $${params.length} ESCAPE '\\'`;
      if (number) { params.push(number); clause += ` OR c.membership_number = $${params.length}`; }
      else if (digits.length >= 4) { params.push(`%${digits}%`); clause += ` OR c.membership_number LIKE $${params.length}`; }
      where.push(clause + ")");
    }
    if (STATUSES.includes(status)) { params.push(status); where.push(`c.status = $${params.length}`); }
    const whereSql = where.length ? "WHERE " + where.join(" AND ") : "";
    const lim = Math.min(Math.max(parseInt(limit, 10) || 25, 1), 100);
    const off = Math.max(parseInt(offset, 10) || 0, 0);

    const [rows, total, stats] = await Promise.all([
      db.query(
        `SELECT c.*, u.name AS user_name, u.email AS user_email, COALESCE(a.points_balance, 0) AS points_balance
           FROM clubcards c JOIN users u ON u.id = c.user_id
           LEFT JOIN rewards_accounts a ON a.user_id::text = c.user_id::text
           ${whereSql} ORDER BY c.created_at DESC, c.id LIMIT ${lim} OFFSET ${off}`, params),
      db.query(`SELECT COUNT(*)::int AS n FROM clubcards c JOIN users u ON u.id = c.user_id ${whereSql}`, params),
      db.query(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status = 'active')::int AS active, COUNT(*) FILTER (WHERE status = 'suspended')::int AS suspended FROM clubcards`)
    ]);
    return {
      members: rows.rows.map(row => ({
        userId: row.user_id, name: row.user_name, email: row.user_email,
        membershipNumber: row.membership_number, membershipNumberDisplay: formatMembershipNumber(row.membership_number),
        status: row.status, points: Number(row.points_balance), memberSince: iso(row.created_at)
      })),
      total: total.rows[0].n,
      stats: stats.rows[0]
    };
  }

  async function setStatus(userId, status, reason, ctx) {
    if (!STATUSES.includes(status)) return { error: "Status must be active or suspended" };
    const note = String(reason || "").trim().slice(0, 300);
    if (status === "suspended" && !note) return { error: "A reason is required to suspend a Clubcard" };
    return withTransaction(async client => {
      const locked = await client.query(`SELECT * FROM clubcards WHERE user_id = $1 FOR UPDATE`, [userId]);
      if (!locked.rows.length) return { error: "That customer has no Clubcard", notFound: true };
      const card = rowToCard(locked.rows[0]);
      if (card.status === status) return { card, unchanged: true };
      const updated = await client.query(
        `UPDATE clubcards SET status = $2, status_reason = $3, suspended_at = $4, updated_at = now()
          WHERE user_id = $1 RETURNING *`,
        [userId, status, status === "suspended" ? note : null, status === "suspended" ? new Date().toISOString() : null]
      );
      await logAudit(client, { userId, cardId: card.id, action: status === "suspended" ? "suspend" : "reactivate", actor: ctx.actor, reason: note || null, ip: ctx.ip });
      return { card: rowToCard(updated.rows[0]) };
    });
  }

  // Issues a new QR token and immediately invalidates the old one (lost phone,
  // leaked screenshot). The membership number does not change.
  async function regenerateQr(userId, reason, ctx) {
    const note = String(reason || "").trim().slice(0, 300) || null;
    return withTransaction(async client => {
      const locked = await client.query(`SELECT * FROM clubcards WHERE user_id = $1 FOR UPDATE`, [userId]);
      if (!locked.rows.length) return { error: "That customer has no Clubcard", notFound: true };
      const card = rowToCard(locked.rows[0]);
      const updated = await client.query(
        `UPDATE clubcards SET qr_token = $2, qr_version = qr_version + 1, updated_at = now() WHERE user_id = $1 RETURNING *`,
        [userId, generateQrToken()]
      );
      await logAudit(client, { userId, cardId: card.id, action: "qr_reissued", actor: ctx.actor, reason: note, ip: ctx.ip });
      return { card: rowToCard(updated.rows[0]) };
    });
  }

  // Resolves a scanned payload or typed number to a member. Staff-facing only.
  async function resolveForStaff({ payload, membershipNumber }, ctx) {
    let found = null, how = null;
    if (payload !== undefined) {
      const token = parseQrPayload(payload);
      if (!token) return { valid: false, reason: "not_a_clubcard" };
      found = await memberRow(`c.qr_token = $1`, [token]);
      how = "scan";
    } else {
      const number = normaliseMembershipNumber(membershipNumber);
      if (!number) return { valid: false, reason: "bad_number" };
      found = await memberRow(`c.membership_number = $1`, [number]);
      how = "lookup";
    }
    if (!found) return { valid: false, reason: "unknown_card" };
    await logAudit(db, { userId: found.card.userId, cardId: found.card.id, action: how, actor: ctx.actor, ip: ctx.ip })
      .catch(e => logger.error("[clubcard] scan audit failed:", e.message));
    const active = found.card.status === "active";
    return {
      valid: active,
      reason: active ? null : "suspended",
      member: {
        userId: found.card.userId, name: found.name, membershipNumber: found.card.membershipNumber,
        membershipNumberDisplay: formatMembershipNumber(found.card.membershipNumber),
        status: found.card.status, statusReason: found.card.statusReason, points: found.points, memberSince: found.card.createdAt
      }
    };
  }

  // ---------- HTTP routes ----------
  function mount(app, { requireAuth, requireAdmin, makeRateLimiter, getUserById }) {
    const noStore = (req, res, next) => { res.set("Cache-Control", "no-store"); next(); };
    const needSchema = (req, res, next) => schemaReady ? next() : res.status(503).json({ error: "Clubcard is not available right now" });
    const scanLimit = makeRateLimiter({ windowMs: 15 * 60 * 1000, max: 300 });
    const ctxOf = req => ({ actor: adminActor(), ip: req.ip || null });
    const fail = (res, scope, error, message) => {
      logger.error(`[clubcard] ${scope}:`, error.message);
      res.status(500).json({ error: message });
    };
    const pageParams = req => ({
      limit: Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50),
      offset: Math.max(parseInt(req.query.offset, 10) || 0, 0)
    });

    // ---- customer ----
    app.get("/api/clubcard/me", noStore, requireAuth, needSchema, async (req, res) => {
      try {
        const { card } = await ensureCard(req.user.id);
        const [points, summary] = await Promise.all([balanceFor(req.user.id), customerSummary(req.user.id)]);
        res.json({
          card: cardView(card, req.user.name, points),
          business: { name: "MyShopSwift", tagline: "Shop Easy. Order Fast. Delivered Swift." },
          summary: {
            earned: summary.earned, redeemed: summary.redeemed,
            voucherPointsPerPound: summary.voucherPointsPerPound,
            redeemableValue: Math.floor(points / summary.voucherPointsPerPound)
          },
          vouchers: summary.vouchers,
          serverTime: new Date().toISOString()
        });
      } catch (error) { fail(res, "me", error, "Could not load your Clubcard"); }
    });

    app.get("/api/clubcard/me/history", noStore, requireAuth, needSchema, async (req, res) => {
      try {
        const { limit, offset } = pageParams(req);
        res.json(await historyFor(req.user.id, limit, offset));
      } catch (error) { fail(res, "history", error, "Could not load your points history"); }
    });

    // ---- admin ----
    app.get("/api/clubcard/admin/members", noStore, requireAdmin, needSchema, async (req, res) => {
      try { res.json(await listMembers(req.query)); }
      catch (error) { fail(res, "admin list", error, "Could not load Clubcard members"); }
    });

    app.get("/api/clubcard/admin/members/:userId", noStore, requireAdmin, needSchema, async (req, res) => {
      try {
        const userId = req.params.userId;
        const user = await getUserById(userId);
        if (!user) return res.status(404).json({ error: "Unknown customer" });
        await ensureCard(userId); // lets an admin open a brand-new customer straight away
        const member = await memberByUserId(userId);
        const [history, audit, summary] = await Promise.all([historyFor(userId, 50, 0), auditFor(userId), customerSummary(userId)]);
        res.json({
          member: {
            userId, name: member.name, email: member.email, phone: user.phone || "",
            membershipNumber: member.card.membershipNumber,
            membershipNumberDisplay: formatMembershipNumber(member.card.membershipNumber),
            status: member.card.status, statusReason: member.card.statusReason,
            memberSince: member.card.createdAt, qrVersion: member.card.qrVersion,
            qrPayload: qrPayloadFor(member.card.qrToken), points: member.points
          },
          summary: { earned: summary.earned, redeemed: summary.redeemed },
          vouchers: summary.vouchers,
          transactions: history.transactions,
          audit
        });
      } catch (error) { fail(res, "admin detail", error, "Could not load this member"); }
    });

    app.post("/api/clubcard/admin/members/:userId/status", requireAdmin, needSchema, async (req, res) => {
      try {
        const { status, reason } = req.body || {};
        const result = await setStatus(req.params.userId, status, reason, ctxOf(req));
        if (result.error) return res.status(result.notFound ? 404 : 400).json({ error: result.error });
        res.json({ status: result.card.status, unchanged: !!result.unchanged });
      } catch (error) { fail(res, "admin status", error, "Could not change Clubcard status"); }
    });

    app.post("/api/clubcard/admin/members/:userId/regenerate-qr", requireAdmin, needSchema, async (req, res) => {
      try {
        const result = await regenerateQr(req.params.userId, (req.body || {}).reason, ctxOf(req));
        if (result.error) return res.status(result.notFound ? 404 : 400).json({ error: result.error });
        res.json({ qrVersion: result.card.qrVersion, qrPayload: qrPayloadFor(result.card.qrToken) });
      } catch (error) { fail(res, "admin qr", error, "Could not re-issue the QR code"); }
    });

    // Staff scanning. Only the admin session can call this, and every scan is logged.
    app.post("/api/clubcard/admin/scan", noStore, requireAdmin, needSchema, scanLimit, async (req, res) => {
      try {
        const body = req.body || {};
        const result = await resolveForStaff(
          typeof body.payload === "string" ? { payload: body.payload } : { membershipNumber: body.membershipNumber },
          ctxOf(req)
        );
        // Unknown / malformed cards get the same generic answer, so this endpoint
        // can't be used to probe which numbers or tokens exist.
        if (!result.member) return res.status(404).json({ valid: false, error: "This is not a valid MyShopSwift Clubcard" });
        res.json(result);
      } catch (error) { fail(res, "admin scan", error, "Could not check this Clubcard"); }
    });
  }

  return {
    ensureSchema, ensureCard, getCardByUserId, backfillMissing, isSuspended,
    adjustmentAuditHook, mount,
    // exposed for tests
    _internals: { setStatus, regenerateQr, resolveForStaff, listMembers, historyFor, auditFor, customerSummary, cardView, isReady: () => schemaReady, markReady: () => { schemaReady = true; } }
  };
};

Object.assign(module.exports, {
  luhnCheckDigit, luhnValid, generateMembershipNumber, formatMembershipNumber,
  normaliseMembershipNumber, generateQrToken, qrPayloadFor, parseQrPayload
});
