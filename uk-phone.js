const sms = require("./sms");

// The store supports UK mobile numbers for checkout SMS and order contact.
// Accept national format plus legacy E.164 input, then always return E.164.
function normaliseUkCheckoutPhone(phone) {
  if (typeof phone !== "string" || !/^[0-9+\-() ]{7,20}$/.test(phone.trim())) return null;
  const normalised = sms.normalisePhone(phone.trim());
  return normalised && /^\+447\d{9}$/.test(normalised) ? normalised : null;
}

module.exports = { normaliseUkCheckoutPhone };
