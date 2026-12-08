"use strict";

// Rewards: per-order processing guard, reversal and reinstatement.
//   node --test tests/rewards-guard.test.js
//
// Runs the REAL rewards.js against an in-memory PostgreSQL stand-in
// (tests/helpers/fake-pg.js: transactions, row locks, rollback). No real
// database is involved; see that file for exactly what is and isn't emulated.

const test = require("node:test");
const assert = require("node:assert/strict");
const { FakePg } = require("./helpers/fake-pg");

// The server calls rewards with the merchandise subtotal as `total`.
const mkOrder = (n, userId, subtotal) => ({ id: `order-${String(n).padStart(4, "0")}-aaaa-bbbb`, userId, total: subtotal });

function setup(opts) {
  const db = new FakePg(opts);
  const rewards = require("../rewards")(db);
  return { db, rewards };
}

// Invariants that must hold after every scenario.
function assertLedgerIntact(db, startBalances = {}) {
  const seen = new Set();
  for (const t of db.transactions) {
    if (t.ref_id) {
      const key = t.type + "|" + t.ref_id;
      assert.ok(!seen.has(key), `duplicate ledger entry for ${key}`);
      seen.add(key);
    }
  }
  for (const [userId, acct] of db.accounts) {
    const start = startBalances[userId] || 0;
    assert.equal(Math.round((start + db.ledgerSum(userId)) * 100) / 100, Number(acct.points_balance), `balance of ${userId} equals its starting balance plus its ledger`);
  }
  assert.ok(!db.statements.some(s => /^(DELETE|TRUNCATE)/i.test(s) || /^UPDATE rewards_transactions/i.test(s)), "ledger rows are only ever added, never changed or deleted");
}
const byType = (db, userId, orderId, type) => db.ledger(userId, orderId).filter(t => t.type === type);

test("1. delivered -> shipped -> delivered (a £25 order): points reversed then restored exactly once, order counted once", async () => {
  const { db, rewards } = setup();
  db.addAccount("cust", { balance: 100 });
  const o = mkOrder(1, "cust", 25);   // 2 points

  assert.equal((await rewards.processQualifyingPurchase(o)).action, "processed");
  assert.equal(db.balance("cust"), 102); assert.equal(db.count("cust"), 1);

  assert.equal((await rewards.reverseQualifyingPurchase(o)).action, "reversed");           // moved to shipped
  assert.equal(db.balance("cust"), 100); assert.equal(db.count("cust"), 1);

  const again = await rewards.processQualifyingPurchase(o);                                  // delivered again
  assert.equal(again.action, "reinstated"); assert.equal(again.restored, 1);
  assert.equal(db.balance("cust"), 102, "original points restored");
  assert.equal(db.count("cust"), 1, "reinstatement does not count the order again");
  assert.deepEqual(db.ledger("cust", o.id).map(t => [t.type, Number(t.points)]), [["purchase", 2], ["reversal", -2], ["purchase", 2]]);
  assert.match(byType(db, "cust", o.id, "purchase")[1].reason, /^Reinstated: Order order-00/);

  // saving "delivered" again, and a second full cycle, change nothing extra
  assert.equal((await rewards.processQualifyingPurchase(o)).action, "already_processed");
  await rewards.reverseQualifyingPurchase(o); await rewards.processQualifyingPurchase(o);
  assert.equal(db.balance("cust"), 102); assert.equal(db.count("cust"), 1);
  assert.equal(byType(db, "cust", o.id, "purchase").length, 3, "original + two reinstatements, each with its own reference");
  assert.equal(byType(db, "cust", o.id, "reversal").length, 2);
  assertLedgerIntact(db, { cust: 100 });
});

test("2. a £5 order (zero points): recorded as processed, repeated delivery never re-counts or pays a repeat bonus", async () => {
  const { db, rewards } = setup();
  db.addAccount("cust", { balance: 50 });
  const small = mkOrder(2, "cust", 5);   // 0 points: no purchase ledger entry

  assert.equal((await rewards.processQualifyingPurchase(small)).action, "processed");
  assert.equal(db.ledger("cust", small.id).length, 0, "no ledger entry exists for a zero-point order");
  assert.equal(db.guards.get(small.id).state, "active", "…but the order is persistently recorded as processed");
  assert.equal(db.count("cust"), 1);

  await rewards.reverseQualifyingPurchase(small);
  assert.equal(db.guards.get(small.id).state, "reversed");
  const back = await rewards.processQualifyingPurchase(small);
  assert.equal(back.action, "reinstated"); assert.equal(back.restored, 0);
  await rewards.reverseQualifyingPurchase(small); await rewards.processQualifyingPurchase(small);
  await rewards.processQualifyingPurchase(small);   // saving "delivered" twice

  assert.equal(db.count("cust"), 1, "still counted exactly once");
  assert.equal(db.balance("cust"), 50, "balance never moved: no repeat bonus for the same order");
  assert.equal(db.ledger("cust").length, 0);

  // the customer's NEXT real order is correctly treated as a repeat purchase, once
  const next = mkOrder(3, "cust", 30);
  await rewards.processQualifyingPurchase(next);
  assert.deepEqual(db.ledger("cust", next.id).map(t => [t.type, Number(t.points)]), [["purchase", 3], ["repeat_bonus", 10]]);
  assert.equal(db.count("cust"), 2);
  assertLedgerIntact(db, { cust: 50 });
});

test("3. a £10 order (exactly one point) behaves the same way across repeated delivery", async () => {
  const { db, rewards } = setup();
  db.addAccount("cust", { balance: 0 });
  const o = mkOrder(4, "cust", 10);
  await rewards.processQualifyingPurchase(o);
  assert.equal(db.balance("cust"), 1);
  for (let i = 0; i < 3; i++) {
    await rewards.reverseQualifyingPurchase(o);
    assert.equal(db.balance("cust"), 0);
    await rewards.processQualifyingPurchase(o);
    assert.equal(db.balance("cust"), 1);
  }
  assert.equal(db.count("cust"), 1);
  assert.equal(byType(db, "cust", o.id, "repeat_bonus").length, 0);
  assertLedgerIntact(db);
});

test("4. repeat customer: purchase points and repeat bonus are reversed and restored together, once", async () => {
  const { db, rewards } = setup();
  db.addAccount("cust", { balance: 20, count: 1 });   // has ordered before
  const o = mkOrder(5, "cust", 40);                   // 4 points + 10 bonus

  await rewards.processQualifyingPurchase(o);
  assert.equal(db.balance("cust"), 34); assert.equal(db.count("cust"), 2);
  await rewards.reverseQualifyingPurchase(o);
  assert.equal(db.balance("cust"), 20);
  await rewards.processQualifyingPurchase(o);
  assert.equal(db.balance("cust"), 34, "both restored");
  assert.equal(db.count("cust"), 2, "no extra count");
  await rewards.processQualifyingPurchase(o);          // saved twice
  assert.equal(db.balance("cust"), 34);
  assert.equal(byType(db, "cust", o.id, "repeat_bonus").length, 2, "original + one reinstatement only");
  assert.equal(byType(db, "cust", o.id, "reversal").length, 2);
  assertLedgerIntact(db, { cust: 20 });
});

test("5. referred customer's first order: referral reward reversed and restored once, never paid twice", async () => {
  const { db, rewards } = setup();
  db.addAccount("referrer", { balance: 0, count: 3 });
  db.addAccount("cust", { balance: 0, count: 0, referredBy: "referrer" });
  db.addReferral("ref-1", "referrer", "cust");
  const o = mkOrder(6, "cust", 50);   // 5 points to the customer, 10 referral to the referrer

  await rewards.processQualifyingPurchase(o);
  assert.equal(db.balance("cust"), 5); assert.equal(db.balance("referrer"), 10);
  assert.equal(db.referrals.get("ref-1").status, "rewarded");
  assert.equal(byType(db, "cust", o.id, "repeat_bonus").length, 0, "first order is not a repeat");

  await rewards.reverseQualifyingPurchase(o);
  assert.equal(db.balance("cust"), 0); assert.equal(db.balance("referrer"), 0);
  assert.equal(db.referrals.get("ref-1").status, "reversed");

  await rewards.processQualifyingPurchase(o);
  assert.equal(db.balance("cust"), 5); assert.equal(db.balance("referrer"), 10, "referral reward restored once");
  assert.equal(db.referrals.get("ref-1").status, "rewarded");
  await rewards.processQualifyingPurchase(o);
  await rewards.reverseQualifyingPurchase(o); await rewards.processQualifyingPurchase(o);
  assert.equal(db.balance("referrer"), 10); assert.equal(db.balance("cust"), 5);
  assert.equal(db.count("cust"), 1);

  // the customer's second order must not pay the referral again
  const second = mkOrder(7, "cust", 20);
  await rewards.processQualifyingPurchase(second);
  assert.equal(db.balance("referrer"), 10, "referral is first-purchase only");
  assert.equal(byType(db, "cust", second.id, "repeat_bonus").length, 1);
  assertLedgerIntact(db);
});

test("7. two simultaneous requests for the same order award its points exactly once", async () => {
  for (let round = 0; round < 12; round++) {
    const { db, rewards } = setup({ jitter: true });
    db.addAccount("cust", { balance: 0 });
    const o = mkOrder(10 + round, "cust", 30);   // 3 points
    const results = await Promise.all(Array.from({ length: 6 }, () => rewards.processQualifyingPurchase(o)));
    assert.equal(results.filter(r => r.action === "processed").length, 1, "exactly one request did the work");
    assert.equal(results.filter(r => r.action === "already_processed").length, 5);
    assert.equal(db.balance("cust"), 3); assert.equal(db.count("cust"), 1);
    assert.equal(byType(db, "cust", o.id, "purchase").length, 1);
    assertLedgerIntact(db);
  }
});

test("7b. simultaneous deliver/un-deliver requests never duplicate or lose points; two orders of one customer don't deadlock", async () => {
  for (let round = 0; round < 12; round++) {
    const { db, rewards } = setup({ jitter: true });
    db.addAccount("cust", { balance: 0 });
    const a = mkOrder(30 + round, "cust", 30), b = mkOrder(60 + round, "cust", 20);
    await rewards.processQualifyingPurchase(a);
    // a storm of mixed requests, plus a first-time delivery of another order for the same customer
    const jobs = [];
    for (let i = 0; i < 4; i++) { jobs.push(rewards.reverseQualifyingPurchase(a)); jobs.push(rewards.processQualifyingPurchase(a)); }
    jobs.push(rewards.processQualifyingPurchase(b));
    await Promise.race([Promise.all(jobs), new Promise((_, rej) => setTimeout(() => rej(new Error("hung: possible deadlock")), 5000).unref())]);
    const state = db.guards.get(a.id).state;
    const net = db.ledger("cust", a.id).reduce((s, t) => s + Number(t.points), 0);
    assert.equal(net, state === "active" ? 3 : 0, `order A's points match its recorded state (${state})`);
    assert.equal(db.count("cust"), 2, "each order counted exactly once");
    assertLedgerIntact(db);
  }
});

test("8. refund / reversal scenarios: reversal only touches reward entries; points paid for the order and other customers are untouched", async () => {
  const { db, rewards } = setup();
  db.addAccount("cust", { balance: 100 });
  db.addAccount("other", { balance: 77 });
  const o = mkOrder(8, "cust", 60);   // 6 points
  // points the customer spent as payment on this order (written by the payment flow, a different ledger type)
  db.addLegacyTransaction({ id: "pay-1", user_id: "cust", points: -30, type: "payment", order_id: o.id, ref_id: "payment:" + o.id });
  db.accounts.get("cust").points_balance = 70;
  const otherBefore = JSON.stringify([db.accounts.get("other"), db.ledger("other")]);

  await rewards.processQualifyingPurchase(o);                // 76
  await rewards.reverseQualifyingPurchase(o);                // order refunded / cancelled after delivery
  assert.equal(db.balance("cust"), 70, "only the 6 reward points came back out");
  assert.equal(byType(db, "cust", o.id, "payment").length, 1, "the payment entry is never reversed here");
  await rewards.reverseQualifyingPurchase(o); await rewards.reverseQualifyingPurchase(o);   // repeated cancel saves
  assert.equal(byType(db, "cust", o.id, "reversal").length, 1, "reversed once");
  assert.equal(db.balance("cust"), 70);

  // customer already spent the points: the reversal may take the balance negative (existing rule), reinstatement brings it back
  db.accounts.get("cust").points_balance = 70;
  await rewards.processQualifyingPurchase(o);                // reinstated: 76
  db.accounts.get("cust").points_balance = 2;                // spends most of it elsewhere
  db.addLegacyTransaction({ id: "spend-1", user_id: "cust", points: -74, type: "redemption", ref_id: "r1" });
  await rewards.reverseQualifyingPurchase(o);
  assert.equal(db.balance("cust"), -4, "reversal allowed below zero, recorded in the ledger");
  await rewards.processQualifyingPurchase(o);
  assert.equal(db.balance("cust"), 2);
  assert.equal(JSON.stringify([db.accounts.get("other"), db.ledger("other")]), otherBefore, "other customers untouched");
  assert.ok(!db.statements.some(s => /^DELETE/i.test(s)));
});

test("legacy data: orders processed before the guard existed keep their points and are not counted again", async () => {
  const { db, rewards } = setup();
  db.addAccount("a", { balance: 5, count: 1 });
  db.addAccount("b", { balance: 0, count: 1 });
  db.addAccount("bystander", { balance: 9, count: 4 });
  const bystanderBefore = JSON.stringify([db.accounts.get("bystander"), db.ledger("bystander")]);

  // order L1: delivered long ago (purchase entry, never reversed) -> must stay "already processed"
  const l1 = mkOrder(101, "a", 50);
  db.addLegacyTransaction({ id: "L1p", user_id: "a", points: 5, type: "purchase", order_id: l1.id, ref_id: l1.id, reason: "Order order-01" });
  // order L2: delivered, then reversed by the old code -> delivering it again must restore it once
  const l2 = mkOrder(102, "b", 50);
  db.addLegacyTransaction({ id: "L2p", user_id: "b", points: 5, type: "purchase", order_id: l2.id, ref_id: l2.id, reason: "Order order-02" });
  db.addLegacyTransaction({ id: "L2r", user_id: "b", points: -5, type: "reversal", order_id: l2.id, ref_id: "reversal:L2p", reason: "Reversal: Order order-02" });

  assert.equal((await rewards.processQualifyingPurchase(l1)).action, "already_processed");
  assert.equal(db.balance("a"), 5); assert.equal(db.count("a"), 1); assert.equal(db.ledger("a").length, 1);

  assert.equal((await rewards.processQualifyingPurchase(l2)).action, "reinstated");
  assert.equal(db.balance("b"), 5); assert.equal(db.count("b"), 1, "no extra count for a legacy order");
  assert.equal((await rewards.processQualifyingPurchase(l2)).action, "already_processed");
  assert.equal(byType(db, "b", l2.id, "purchase").length, 2, "original + one reinstatement");

  // the old and new code agree on how to take it back out again
  await rewards.reverseQualifyingPurchase(l1);
  assert.equal(db.balance("a"), 0);
  assert.equal(JSON.stringify([db.accounts.get("bystander"), db.ledger("bystander")]), bystanderBefore, "unrelated customers untouched");
  assert.equal(db.transactions.find(t => t.id === "L1p").points, 5, "existing ledger rows are never rewritten");
  assertLedgerIntact(db, { a: 0, b: 0, bystander: 9 });   // a's 5 points ARE the legacy ledger entry
});

test("a legacy zero-point order has no trace in the ledger: known limitation, counted at most once after the upgrade", async () => {
  const { db, rewards } = setup();
  db.addAccount("cust", { balance: 0, count: 1 });   // count 1 came from an earlier zero-point delivery under the old code
  const o = mkOrder(110, "cust", 4);
  await rewards.processQualifyingPurchase(o);        // first time the new guard sees it
  await rewards.reverseQualifyingPurchase(o); await rewards.processQualifyingPurchase(o); await rewards.processQualifyingPurchase(o);
  // Under the old code this order was counted (count 1) and, being below the points threshold, left no ledger entry.
  // The new code cannot tell it from a genuine new order of a repeat customer, so ONE repeat bonus and ONE extra
  // count can be paid for such a legacy order on its first re-delivery after the upgrade; after that it is stable.
  assert.equal(db.count("cust"), 2);
  assert.equal(db.balance("cust"), 10);
  assert.equal(byType(db, "cust", o.id, "repeat_bonus").length, 2, "original + one reinstatement, no further bonuses");
});

test("failure inside processing leaves nothing half-done and a retry completes it without duplicates", async () => {
  const { db, rewards } = setup();
  db.addAccount("cust", { balance: 0 });
  const o = mkOrder(120, "cust", 30);
  const realQuery = db._exec.bind(db);
  let failed = false;
  db._exec = async (client, q, p) => {
    if (!failed && q.startsWith("UPDATE rewards_accounts SET qualifying_purchase_count")) { failed = true; throw new Error("connection lost"); }
    return realQuery(client, q, p);
  };
  await assert.rejects(rewards.processQualifyingPurchase(o), /connection lost/);
  assert.equal(db.count("cust"), 0, "order not counted");
  assert.equal(db.guards.get(o.id).state, "new", "guard still says 'not processed', so the retry finishes the job (and counts the order)");
  assert.equal(db.guards.get(o.id).counted, false);
  assert.equal((await rewards.processQualifyingPurchase(o)).action, "processed");
  assert.equal(byType(db, "cust", o.id, "purchase").length, 1, "points were not awarded twice by the retry");
  assert.equal(db.balance("cust"), 3); assert.equal(db.count("cust"), 1);
  assertLedgerIntact(db);
});

test("the guard table is created on first use, so a missed deploy step cannot break order handling", async () => {
  const { db, rewards } = setup();
  db.addAccount("cust", { balance: 0 });
  assert.equal(db.guardTableCreated, false);
  await rewards.processQualifyingPurchase(mkOrder(130, "cust", 20));
  assert.equal(db.guardTableCreated, true);
  assert.equal((await rewards.ensureSchema()).ok, true);
});
