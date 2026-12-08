"use strict";

// In-memory stand-in for the tables clubcard.js and rewards.js touch. Like the
// other fakes in this folder it understands exactly the SQL those files issue,
// so it proves APPLICATION LOGIC (idempotency, locking order, audit atomicity,
// access rules). It does not prove the SQL itself: run the checklist in the
// README against a real PostgreSQL (e.g. a Neon branch) before going live.
//
// Row locks: `SELECT ... FOR UPDATE` on rewards_accounts / clubcards makes later
// lockers wait until the holder COMMITs, ROLLBACKs or releases — enough to
// reproduce the real race rewards.js has to survive.

const tick = () => new Promise(resolve => setImmediate(resolve));
const norm = sql => sql.replace(/\s+/g, " ").trim();

function createFakeDb({ users = [] } = {}) {
  const state = {
    users: users.map(u => ({ created_at: new Date("2026-01-01"), ...u })),
    clubcards: [],
    clubcard_audit_log: [],
    rewards_accounts: [],
    rewards_transactions: [],
    rewards_vouchers: [],
    rewards_settings: [{ id: 1, account_creation: 10, purchase_amount_per_point: 10, referral: 10, review: 10, repeat_purchase_bonus: 10, voucher_points_per_pound: 10, updated_at: new Date() }]
  };
  const locks = new Map(); // "table:user" -> { owner, waiters: [] }
  const log = [];          // every SQL statement, for assertions
  let tableMissing = false;

  function releaseLocks(owner) {
    for (const [key, lock] of locks) {
      if (lock.owner !== owner) continue;
      const next = lock.waiters.shift();
      if (next) { lock.owner = next.owner; next.resolve(); } else locks.delete(key);
    }
  }
  async function acquire(key, owner) {
    const lock = locks.get(key);
    if (!lock) { locks.set(key, { owner, waiters: [] }); return; }
    if (lock.owner === owner) return;
    await new Promise(resolve => lock.waiters.push({ owner, resolve }));
  }
  const uniqueViolation = () => Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" });
  const clone = o => ({ ...o });

  async function run(owner, sql, params = []) {
    const q = norm(sql);
    log.push({ sql: q, params });
    await tick();
    if (tableMissing && /clubcard/.test(q)) throw Object.assign(new Error('relation "clubcards" does not exist'), { code: "42P01" });

    if (/^(CREATE|BEGIN|COMMIT|ROLLBACK)/.test(q)) return { rows: [], rowCount: 0 };
    if (q.startsWith("SELECT data_type FROM information_schema.columns")) return { rows: [{ data_type: "text" }] };
    if (q.startsWith("SELECT pg_try_advisory_lock")) return { rows: [{ ok: true }] };
    if (q.startsWith("SELECT pg_advisory_unlock")) return { rows: [{}] };

    // ---------- clubcards ----------
    if (q.startsWith("SELECT * FROM clubcards WHERE user_id = $1")) {
      if (q.endsWith("FOR UPDATE")) await acquire("clubcards:" + params[0], owner);
      return { rows: state.clubcards.filter(c => c.user_id === params[0]).map(clone) };
    }
    if (q.startsWith("SELECT status FROM clubcards WHERE user_id = $1"))
      return { rows: state.clubcards.filter(c => c.user_id === params[0]).map(c => ({ status: c.status })) };
    if (q.startsWith("INSERT INTO clubcards")) {
      const [id, user_id, membership_number, qr_token] = params;
      if (state.clubcards.some(c => c.user_id === user_id)) return { rows: [], rowCount: 0 }; // ON CONFLICT (user_id) DO NOTHING
      if (state.clubcards.some(c => c.membership_number === membership_number || c.qr_token === qr_token)) throw uniqueViolation();
      if (!state.users.some(u => u.id === user_id)) throw Object.assign(new Error("foreign key violation"), { code: "23503" });
      const row = { id, user_id, membership_number, qr_token, qr_version: 1, status: "active", status_reason: null, suspended_at: null, created_at: new Date(), updated_at: new Date() };
      state.clubcards.push(row);
      return { rows: [clone(row)], rowCount: 1 };
    }
    if (q.startsWith("SELECT COUNT(*)::int AS n FROM users u LEFT JOIN clubcards c")) {
      return { rows: [{ n: state.users.filter(u => !state.clubcards.some(c => c.user_id === u.id)).length }] };
    }
    if (q.startsWith("SELECT u.id FROM users u LEFT JOIN clubcards c")) {
      const missing = state.users.filter(u => !state.clubcards.some(c => c.user_id === u.id)).slice(0, params[0]);
      return { rows: missing.map(u => ({ id: u.id })) };
    }
    if (q.startsWith("UPDATE clubcards SET status = $2")) {
      const row = state.clubcards.find(c => c.user_id === params[0]);
      Object.assign(row, { status: params[1], status_reason: params[2], suspended_at: params[3], updated_at: new Date() });
      return { rows: [clone(row)] };
    }
    if (q.startsWith("UPDATE clubcards SET qr_token = $2")) {
      const row = state.clubcards.find(c => c.user_id === params[0]);
      Object.assign(row, { qr_token: params[1], qr_version: row.qr_version + 1, updated_at: new Date() });
      return { rows: [clone(row)] };
    }
    if (q.startsWith("SELECT id FROM clubcards WHERE user_id = $1"))
      return { rows: state.clubcards.filter(c => c.user_id === params[0]).map(c => ({ id: c.id })) };

    // member join (admin detail / scan / lookup)
    if (q.startsWith("SELECT c.*, u.name AS user_name") && q.includes("WHERE c.")) {
      const col = /WHERE c\.(\w+) = \$1/.exec(q)[1];
      const card = state.clubcards.find(c => c[col] === params[0]);
      if (!card) return { rows: [] };
      const user = state.users.find(u => u.id === card.user_id);
      const account = state.rewards_accounts.find(a => a.user_id === card.user_id);
      return { rows: [{ ...card, user_name: user.name, user_email: user.email, points_balance: account ? account.points_balance : 0 }] };
    }
    if (q.startsWith("SELECT c.*, u.name AS user_name")) return { rows: [] }; // list: SQL shape is asserted from `log`
    if (q.startsWith("SELECT COUNT(*)::int AS n FROM clubcards c")) return { rows: [{ n: 0 }] };
    if (q.startsWith("SELECT COUNT(*)::int AS total, COUNT(*) FILTER")) return { rows: [{ total: state.clubcards.length, active: 0, suspended: 0 }] };

    // ---------- audit ----------
    if (q.startsWith("INSERT INTO clubcard_audit_log")) {
      const [id, user_id, clubcard_id, action, actor, points, reason, ref_transaction_id, ip] = params;
      state.clubcard_audit_log.push({ id, user_id, clubcard_id, action, actor, points, reason, ref_transaction_id, ip, created_at: new Date() });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith("SELECT id, action, actor, points, reason, ref_transaction_id, created_at FROM clubcard_audit_log"))
      return { rows: state.clubcard_audit_log.filter(a => a.user_id === params[0]).slice().reverse() };

    // ---------- rewards (the statements rewards.js issues) ----------
    if (q.startsWith("SELECT * FROM rewards_settings WHERE id = 1")) return { rows: state.rewards_settings.map(clone) };
    if (q.startsWith("SELECT * FROM rewards_accounts WHERE user_id = $1")) {
      if (q.endsWith("FOR UPDATE")) await acquire("rewards_accounts:" + params[0], owner);
      return { rows: state.rewards_accounts.filter(a => a.user_id === params[0]).map(clone) };
    }
    if (q.startsWith("SELECT 1 FROM rewards_accounts WHERE referral_code = $1"))
      return { rows: state.rewards_accounts.filter(a => a.referral_code === params[0]).map(() => ({})) };
    if (q.startsWith("INSERT INTO rewards_accounts")) {
      const row = { user_id: params[0], points_balance: 0, referral_code: params[1], referred_by: params[2], signup_bonus_awarded: false, qualifying_purchase_count: 0, created_at: params[3] };
      state.rewards_accounts.push(row);
      return { rows: [clone(row)] };
    }
    if (q.startsWith("SELECT 1 FROM rewards_transactions WHERE type = $1 AND ref_id = $2"))
      return { rows: state.rewards_transactions.filter(t => t.type === params[0] && t.ref_id === params[1]).map(() => ({})) };
    if (q.startsWith("INSERT INTO rewards_transactions")) {
      const [id, user_id, points, type, reason, order_id, referral_id, ref_id, balance_after, created_at] = params;
      const row = { id, user_id, points, type, reason, order_id, referral_id, ref_id, balance_after, created_at: new Date(created_at) };
      state.rewards_transactions.push(row);
      return { rows: [clone(row)] };
    }
    if (q.startsWith("UPDATE rewards_accounts SET points_balance = $1 WHERE user_id = $2")) {
      state.rewards_accounts.find(a => a.user_id === params[1]).points_balance = params[0];
      return { rows: [], rowCount: 1 };
    }
    // Clubcard summary reads
    if (q.startsWith("SELECT COALESCE(SUM(points) FILTER")) {
      const mine = state.rewards_transactions.filter(t => t.user_id === params[0]);
      const earned = mine.filter(t => t.points > 0 && !["payment_reversal", "redemption_reversal", "reversal"].includes(t.type)).reduce((n, t) => n + t.points, 0);
      const redeemed = -mine.filter(t => ["redemption", "payment", "payment_reversal", "redemption_reversal"].includes(t.type)).reduce((n, t) => n + t.points, 0);
      return { rows: [{ earned, redeemed }] };
    }
    if (q.startsWith("SELECT code, points_used, value, status, created_at, redeemed_at FROM rewards_vouchers"))
      return { rows: state.rewards_vouchers.filter(v => v.user_id === params[0]) };
    if (q.startsWith("SELECT id, points, type, reason, order_id, balance_after, created_at FROM rewards_transactions")) {
      const [uid, limit, offset] = params;
      const rows = state.rewards_transactions.filter(t => t.user_id === uid).slice().reverse().slice(offset, offset + limit);
      return { rows };
    }

    throw new Error("fake-clubcard-db: unhandled SQL: " + q.slice(0, 120));
  }

  let nextOwner = 0;
  const db = {
    state, log,
    breakClubcardTables() { tableMissing = true; },
    query: (sql, params) => run("pool-" + ++nextOwner, sql, params),
    async connect() {
      const owner = "client-" + ++nextOwner;
      let snapshot = null;
      return {
        async query(sql, params) {
          const q = norm(sql);
          if (q === "BEGIN") snapshot = JSON.stringify(state, (k, v) => (v instanceof Date ? { $d: v.toISOString() } : v));
          const result = await run(owner, sql, params);
          if (q === "ROLLBACK" && snapshot) {
            const restored = JSON.parse(snapshot, (k, v) => (v && v.$d ? new Date(v.$d) : v));
            Object.keys(state).forEach(key => { state[key] = restored[key]; });
          }
          if (q === "COMMIT" || q === "ROLLBACK") { snapshot = null; releaseLocks(owner); }
          return result;
        },
        release() { releaseLocks(owner); }
      };
    }
  };
  return db;
}

module.exports = { createFakeDb };
