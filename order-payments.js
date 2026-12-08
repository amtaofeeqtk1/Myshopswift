// MyShopSwift — payment verification before delivery.
//
// An admin must not be able to deliver (or move forward) a card order that was
// never actually paid, and must not take the customer's word, the browser's
// word or the admin dropdown's word for it. The only sources trusted here are
// the server's own records of a Stripe-verified payment and Stripe itself.
//
//   order_payment_confirmations   written by the server ONLY after it has
//                                 verified a paid Stripe session (the signed
//                                 webhook, the return-page confirmation, or
//                                 this module's own Stripe lookup). It records
//                                 which Stripe session paid the order.
//   verifyForDelivery(order)      asks Stripe live (so a later refund is seen
//                                 too) and returns {ok} or a clear admin-facing
//                                 {message}. Orders paid with points need no
//                                 card payment and always pass.
//
// The table is created on first use (CREATE TABLE IF NOT EXISTS, nothing else
// is touched), so a missed deploy step can never break order handling.

module.exports = function ({ db, getStripe }) {

let tableReady = null;
function ensureSchema() {
  if (!tableReady) {
    tableReady = db.query(
      `CREATE TABLE IF NOT EXISTS order_payment_confirmations (
         order_id          TEXT PRIMARY KEY,
         source            TEXT NOT NULL,
         stripe_session_id TEXT,
         confirmed_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
       )`
    ).catch(error => { tableReady = null; throw error; });
  }
  return tableReady;
}

// Best effort by design: failing to write the record must never undo or block
// a payment that Stripe has already taken. (Delivery is then verified with
// Stripe directly, which is why that path does not depend on this row.)
async function recordConfirmation(orderId, source, stripeSessionId) {
  try {
    await ensureSchema();
    await db.query(
      `INSERT INTO order_payment_confirmations (order_id, source, stripe_session_id)
       VALUES ($1, $2, $3) ON CONFLICT (order_id) DO NOTHING`,
      [orderId, source, stripeSessionId || null]
    );
  } catch (error) {
    console.error("[payments] Could not record payment confirmation:", error.code || error.message);
  }
}

async function getConfirmation(orderId) {
  await ensureSchema();
  const result = await db.query(
    `SELECT order_id, source, stripe_session_id FROM order_payment_confirmations WHERE order_id = $1`,
    [orderId]
  );
  return result.rows[0] || null;
}

const SESSION_WINDOW_BEFORE_S = 5 * 60;   // checkout sessions are created right after the order is placed
const SESSION_WINDOW_AFTER_S = 60 * 60;
const MAX_PAGES = 10;

// Stripe cannot search checkout sessions by metadata, so list the ones created
// around the time the order was placed and match on the order id the server
// itself stored in the session's metadata when it created the session.
async function findSessionForOrder(stripe, order) {
  const placed = Math.floor(new Date(order.createdAt).getTime() / 1000);
  if (!Number.isFinite(placed)) return null;
  let startingAfter;
  for (let page = 0; page < MAX_PAGES; page++) {
    const params = { limit: 100, created: { gte: placed - SESSION_WINDOW_BEFORE_S, lte: placed + SESSION_WINDOW_AFTER_S } };
    if (startingAfter) params.starting_after = startingAfter;
    const result = await stripe.checkout.sessions.list(params);
    const match = (result.data || []).find(s => s.metadata && s.metadata.orderId === order.id && s.payment_status === "paid");
    if (match) return match;
    if (!result.has_more || !result.data || !result.data.length) return null;
    startingAfter = result.data[result.data.length - 1].id;
  }
  return null;
}

// Stripe leaves a checkout session's payment_status as "paid" after a refund,
// so a fully refunded payment has to be spotted on the payment itself.
async function isFullyRefunded(stripe, session) {
  if (!session.payment_intent) return false;
  const intentId = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent.id;
  const intent = await stripe.paymentIntents.retrieve(intentId, { expand: ["latest_charge"] });
  const charge = intent && intent.latest_charge && typeof intent.latest_charge === "object" ? intent.latest_charge : null;
  if (!charge) return false;
  return !!charge.refunded || (Number(charge.amount) > 0 && Number(charge.amount_refunded) >= Number(charge.amount));
}

const MESSAGES = {
  awaiting_payment: "This order is still awaiting payment, so it can't be marked as delivered (or moved forward) until Stripe confirms the customer's card payment. You can cancel it instead.",
  no_payment_found: "No completed card payment could be found in Stripe for this order, so it can't be marked as delivered.",
  refunded: "The card payment for this order has been refunded in Stripe, so it can't be marked as delivered.",
  unavailable: "Payment verification with Stripe isn't available right now, so this order can't be marked as delivered. Please try again shortly."
};
const fail = (code, status) => ({ ok: false, code, httpStatus: status, message: MESSAGES[code] });

// Decides whether `order` may be delivered. Returns:
//   { ok: true, via: "not_required" | "stripe", session? }
//   { ok: false, code, httpStatus, message }
// `session` is returned when Stripe shows a paid session (the caller may then
// finish confirming an order whose webhook never arrived).
async function verifyForDelivery(order) {
  if (order.paymentMethod !== "card") return { ok: true, via: "not_required" };   // paid with points

  const stripe = getStripe();
  if (!stripe) return fail("unavailable", 503);

  try {
    let session = null;
    const recorded = await getConfirmation(order.id);
    if (recorded && recorded.stripe_session_id) {
      const found = await stripe.checkout.sessions.retrieve(recorded.stripe_session_id);
      if (found && found.metadata && found.metadata.orderId === order.id && found.payment_status === "paid") session = found;
    }
    if (!session) session = await findSessionForOrder(stripe, order);

    if (!session) return fail(order.status === "awaiting_payment" ? "awaiting_payment" : "no_payment_found", 409);
    if (await isFullyRefunded(stripe, session)) return fail("refunded", 409);

    if (!recorded) await recordConfirmation(order.id, "admin_stripe_check", session.id);
    return { ok: true, via: "stripe", session };
  } catch (error) {
    console.error("[payments] Stripe verification failed for order", String(order.id).slice(0, 8) + ":", error.message);
    return fail("unavailable", 503);
  }
}

return { ensureSchema, recordConfirmation, getConfirmation, verifyForDelivery, MESSAGES };

};
