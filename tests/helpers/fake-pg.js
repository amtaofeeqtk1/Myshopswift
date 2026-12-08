"use strict";

// A small in-memory stand-in for the PostgreSQL pool, covering exactly the
// statements rewards.js runs, so the rewards logic can be tested in isolation
// (no real database exists in the test environment).
//
// What it emulates faithfully enough for these tests:
//   * BEGIN / COMMIT / ROLLBACK, with rollback undoing the transaction's writes
//   * row locks: SELECT ... FOR UPDATE, UPDATE and INSERT take the row's lock,
//     other transactions WAIT for it until COMMIT/ROLLBACK (this is what makes
//     the "two simultaneous requests" test meaningful; a lock-order mistake
//     in the code under test shows up as a hung test)
//   * INSERT ... ON CONFLICT DO NOTHING (waits for the conflicting row's lock)
//   * every statement yields to the event loop first, so concurrent callers
//     really interleave
// What it does NOT emulate: MVCC. A plain SELECT sees the latest data, even
// another transaction's uncommitted write. Any SQL it doesn't know throws, so
// a change to rewards.js that adds a new statement fails loudly here.

const norm = sql => sql.replace(/\s+/g, " ").trim();
const tick = () => new Promise(resolve => setImmediate(resolve));

class FakePg {
  constructor({ jitter = false } = {}) {
    this.settings = {
      id: 1, account_creation: 10, purchase_amount_per_point: 10, referral: 10, review: 10,
      repeat_purchase_bonus: 10, voucher_points_per_pound: 10, updated_at: new Date().toISOString()
    };
    this.accounts = new Map();      // user_id -> row
    this.transactions = [];         // rows, insertion order
    this.referrals = new Map();     // id -> row
    this.guards = new Map();        // order_id -> row (rewards_order_processing)
    this.guardTableCreated = false;
    this.locks = new Map();         // key -> { owner, waiters: [] }
    this.jitter = jitter;
    this.statements = [];           // normalised SQL log, for assertions
    this.nextTx = 1;
    this.seq = 0;
  }

  // ---- test helpers (direct data setup / inspection) ----
  addAccount(userId, { balance = 0, count = 0, referredBy = null } = {}) {
    this.accounts.set(userId, {
      user_id: userId, points_balance: balance, referral_code: "MSWIFT-" + userId.toUpperCase().slice(0, 6),
      referred_by: referredBy, signup_bonus_awarded: true, qualifying_purchase_count: count, created_at: new Date().toISOString()
    });
  }
  addReferral(id, referrer, referred) {
    this.referrals.set(id, {
      id, referrer_user_id: referrer, referred_user_id: referred, referral_code_used: "X", status: "pending",
      qualifying_order_id: null, created_at: new Date().toISOString(), rewarded_at: null
    });
  }
  addLegacyTransaction(row) {   // a ledger row written by the pre-guard code
    this.transactions.push({ balance_after: 0, referral_id: null, order_id: null, ref_id: null, reason: "", created_at: new Date().toISOString(), ...row });
  }
  balance(userId) { return Number(this.accounts.get(userId).points_balance); }
  count(userId) { return this.accounts.get(userId).qualifying_purchase_count || 0; }
  ledger(userId, orderId) { return this.transactions.filter(t => t.user_id === userId && (!orderId || t.order_id === orderId)); }
  ledgerSum(userId) { return Math.round(this.transactions.filter(t => t.user_id === userId).reduce((a, t) => a + Number(t.points), 0) * 100) / 100; }

  // ---- pool interface used by rewards.js ----
  query(sql, params) { return this._run(null, sql, params || []); }
  async connect() {
    const db = this;
    const client = {
      txId: null, undo: [], held: new Set(),
      query(sql, params) { return db._run(client, sql, params || []); },
      release() {}
    };
    return client;
  }

  // ---- locking ----
  async _lock(client, key) {
    if (client.held.has(key)) return;
    for (;;) {
      const lock = this.locks.get(key);
      if (!lock) { this.locks.set(key, { owner: client, waiters: [] }); client.held.add(key); return; }
      await new Promise(resolve => lock.waiters.push(resolve));
    }
  }
  _releaseAll(client) {
    for (const key of client.held) {
      const lock = this.locks.get(key);
      this.locks.delete(key);
      if (lock) lock.waiters.forEach(w => w());
    }
    client.held.clear();
  }

  async _run(realClient, sql, params) {
    const q = norm(sql);
    this.statements.push(q);
    await tick();
    if (this.jitter && Math.random() < 0.5) await tick();

    if (q === "BEGIN") { realClient.txId = this.nextTx++; realClient.undo = []; return { rows: [] }; }
    if (q === "COMMIT") { realClient.undo = []; realClient.txId = null; this._releaseAll(realClient); return { rows: [] }; }
    if (q === "ROLLBACK") {
      for (const fn of realClient.undo.reverse()) fn();
      realClient.undo = []; realClient.txId = null; this._releaseAll(realClient); return { rows: [] };
    }

    // statements outside BEGIN are their own transaction
    const client = realClient || { txId: null, undo: [], held: new Set() };
    try {
      return await this._exec(client, q, params);
    } finally {
      if (!realClient || realClient.txId === null) this._releaseAll(client);
    }
  }

  async _exec(client, q, p) {
    let m;

    // ---------- settings ----------
    if (q === "SELECT * FROM rewards_settings WHERE id = 1") return { rows: [{ ...this.settings }] };

    // ---------- accounts ----------
    if ((m = q.match(/^SELECT \* FROM rewards_accounts WHERE user_id = \$1( FOR UPDATE)?$/))) {
      if (m[1]) await this._lock(client, "acct:" + p[0]);
      const row = this.accounts.get(p[0]);
      return { rows: row ? [{ ...row }] : [] };
    }
    if (q === "SELECT 1 FROM rewards_accounts WHERE referral_code = $1 LIMIT 1") {
      return { rows: [...this.accounts.values()].some(a => a.referral_code === p[0]) ? [{ "?column?": 1 }] : [] };
    }
    if (q.startsWith("INSERT INTO rewards_accounts") && q.includes("RETURNING *")) {
      // (user_id, points_balance, referral_code, referred_by, signup_bonus_awarded, qualifying_purchase_count, created_at)
      const [userId, code, a3, a4] = p;
      const referredBy = q.includes("VALUES ($1, 0, $2, NULL, false, 0, $3)") ? null : a3;
      const createdAt = q.includes("VALUES ($1, 0, $2, NULL, false, 0, $3)") ? a3 : a4;
      await this._lock(client, "acct:" + userId);
      if (this.accounts.has(userId)) { const e = new Error("duplicate key"); e.code = "23505"; throw e; }
      const row = { user_id: userId, points_balance: 0, referral_code: code, referred_by: referredBy, signup_bonus_awarded: false, qualifying_purchase_count: 0, created_at: createdAt };
      this.accounts.set(userId, row);
      client.undo.push(() => this.accounts.delete(userId));
      return { rows: [{ ...row }] };
    }
    if (q === "UPDATE rewards_accounts SET points_balance = $1 WHERE user_id = $2") {
      await this._lock(client, "acct:" + p[1]);
      const row = this.accounts.get(p[1]); const old = row.points_balance;
      row.points_balance = p[0]; client.undo.push(() => { row.points_balance = old; });
      return { rows: [] };
    }
    if (q === "UPDATE rewards_accounts SET qualifying_purchase_count = COALESCE(qualifying_purchase_count, 0) + 1 WHERE user_id = $1") {
      await this._lock(client, "acct:" + p[0]);
      const row = this.accounts.get(p[0]); const old = row.qualifying_purchase_count;
      row.qualifying_purchase_count = (old || 0) + 1; client.undo.push(() => { row.qualifying_purchase_count = old; });
      return { rows: [] };
    }

    // ---------- ledger ----------
    if ((m = q.match(/^SELECT 1 FROM rewards_transactions WHERE type = (\$1|'reversal'|'referral') AND ref_id = (\$1|\$2) LIMIT 1$/))) {
      const type = m[1] === "$1" ? p[0] : m[1].replace(/'/g, "");
      const ref = m[2] === "$2" ? p[1] : p[0];
      return { rows: this.transactions.some(t => t.type === type && t.ref_id === ref) ? [{ "?column?": 1 }] : [] };
    }
    if (q === "SELECT * FROM rewards_transactions WHERE order_id = $1 AND type = ANY($2::text[])") {
      return { rows: this.transactions.filter(t => t.order_id === p[0] && p[1].includes(t.type)).map(t => ({ ...t })) };
    }
    if (q === "SELECT ref_id FROM rewards_transactions WHERE order_id = $1 AND type = 'reversal'") {
      return { rows: this.transactions.filter(t => t.order_id === p[0] && t.type === "reversal").map(t => ({ ref_id: t.ref_id })) };
    }
    if (q.startsWith("INSERT INTO rewards_transactions") && q.includes("RETURNING *")) {
      const [id, user_id, points, type, reason, order_id, referral_id, ref_id, balance_after, created_at] = p;
      const row = { id, user_id, points, type, reason, order_id, referral_id, ref_id, balance_after, created_at: created_at + "#" + String(++this.seq).padStart(6, "0") };
      this.transactions.push(row);
      client.undo.push(() => { this.transactions.splice(this.transactions.indexOf(row), 1); });
      return { rows: [{ ...row, created_at }] };
    }

    // ---------- referrals ----------
    if (q === "SELECT * FROM rewards_referrals WHERE referred_user_id = $1 AND referrer_user_id = $2 AND status = 'pending' LIMIT 1") {
      const r = [...this.referrals.values()].find(x => x.referred_user_id === p[0] && x.referrer_user_id === p[1] && x.status === "pending");
      return { rows: r ? [{ ...r }] : [] };
    }
    const setReferral = (id, fn) => { const r = this.referrals.get(id); const old = { ...r }; fn(r); client.undo.push(() => Object.assign(r, old)); };
    if (q === "UPDATE rewards_referrals SET status = 'rewarded', qualifying_order_id = $1, rewarded_at = $2 WHERE id = $3") {
      setReferral(p[2], r => { r.status = "rewarded"; r.qualifying_order_id = p[0]; r.rewarded_at = p[1]; }); return { rows: [] };
    }
    if (q === "UPDATE rewards_referrals SET status = 'reversed' WHERE id = $1 AND status = 'rewarded'") {
      if (this.referrals.get(p[0]).status === "rewarded") setReferral(p[0], r => { r.status = "reversed"; }); return { rows: [] };
    }
    if (q === "UPDATE rewards_referrals SET status = 'rewarded', rewarded_at = $2 WHERE id = $1 AND status = 'reversed'") {
      if (this.referrals.get(p[0]).status === "reversed") setReferral(p[0], r => { r.status = "rewarded"; r.rewarded_at = p[1]; }); return { rows: [] };
    }

    // ---------- per-order processing guard ----------
    if (q.startsWith("CREATE TABLE IF NOT EXISTS rewards_order_processing")) { this.guardTableCreated = true; return { rows: [] }; }
    if (q === "SELECT 1 FROM rewards_order_processing WHERE order_id = $1") {
      if (!this.guardTableCreated) throw new Error('relation "rewards_order_processing" does not exist');
      return { rows: this.guards.has(p[0]) ? [{ "?column?": 1 }] : [] };
    }
    if (q === "SELECT * FROM rewards_order_processing WHERE order_id = $1 FOR UPDATE") {
      if (!this.guardTableCreated) throw new Error('relation "rewards_order_processing" does not exist');
      const row = this.guards.get(p[0]);
      if (!row) return { rows: [] };
      await this._lock(client, "guard:" + p[0]);
      return { rows: [{ ...this.guards.get(p[0]) }] };
    }
    if (q.startsWith("INSERT INTO rewards_order_processing") && q.includes("ON CONFLICT (order_id) DO NOTHING")) {
      await this._lock(client, "guard:" + p[0]);   // a conflicting row's owner makes this wait, as a unique index does
      if (!this.guards.has(p[0])) {
        const row = { order_id: p[0], user_id: p[1], state: p[2], counted: p[3], created_at: p[4], updated_at: p[4] };
        this.guards.set(p[0], row); client.undo.push(() => this.guards.delete(p[0]));
      }
      return { rows: [] };
    }
    if (q === "UPDATE rewards_order_processing SET state = $2, counted = counted OR $3, updated_at = $4 WHERE order_id = $1") {
      await this._lock(client, "guard:" + p[0]);
      const row = this.guards.get(p[0]); const old = { ...row };
      row.state = p[1]; row.counted = !!(row.counted || p[2]); row.updated_at = p[3];
      client.undo.push(() => Object.assign(row, old));
      return { rows: [] };
    }

    throw new Error("FakePg: unmocked SQL: " + q);
  }
}

module.exports = { FakePg };
