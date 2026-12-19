"use strict";

const QUANTITY_SCALE = 1000;
const SUPPORTED_UNITS = Object.freeze(["kg", "g", "litre", "ml", "metre", "cm", "lb", "oz"]);

// Only canonical lower-case unit tokens are accepted; whitespace and case
// changes must be corrected explicitly, never normalized silently.
function isSupportedUnit(value) {
  return typeof value === "string" && SUPPORTED_UNITS.includes(value);
}

// Parse a decimal quantity without binary floating point. Exponents and more
// than three fractional digits are rejected instead of being rounded.
function parseQuantity(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value).trim();
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,3}))?$/.exec(text);
  if (!match) return null;
  const whole = Number(match[1]);
  const fraction = Number((match[2] || "").padEnd(3, "0"));
  const scaled = whole * QUANTITY_SCALE + fraction;
  return Number.isSafeInteger(scaled) ? scaled : null;
}

function formatQuantity(scaled) {
  const whole = Math.floor(scaled / QUANTITY_SCALE);
  const fraction = String(scaled % QUANTITY_SCALE).padStart(3, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : String(whole);
}

function parsePence(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,2}))?$/.exec(String(value).trim());
  if (!match) return null;
  const pence = Number(match[1]) * 100 + Number((match[2] || "").padEnd(2, "0"));
  return Number.isSafeInteger(pence) ? pence : null;
}

function lineTotalPence(unitPricePence, quantityScaled) {
  if (!Number.isSafeInteger(unitPricePence) || unitPricePence <= 0 || !Number.isSafeInteger(quantityScaled) || quantityScaled <= 0) return null;
  const numerator = BigInt(unitPricePence) * BigInt(quantityScaled);
  const rounded = (numerator + 500n) / 1000n;
  return rounded <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(rounded) : null;
}

function validateCustomQuantity(config, requested) {
  if (!config || config.enabled !== true) return { ok: false, reason: "custom_quantity_unavailable" };
  if (requested?.variationId !== undefined && requested.variationId !== null && requested.variationId !== "") return { ok: false, reason: "unexpected_variation" };
  if (!isSupportedUnit(config.unit)) return { ok: false, reason: "unsupported_unit" };
  const unit = typeof requested?.unit === "string" ? requested.unit : "";
  if (!isSupportedUnit(unit) || unit !== config.unit) return { ok: false, reason: "invalid_unit" };
  const quantity = parseQuantity(requested?.qty);
  const minimum = parseQuantity(config.minQuantity);
  const step = parseQuantity(config.stepQuantity);
  const stock = parseQuantity(config.stockQuantity);
  const unitPricePence = parsePence(config.unitPrice);
  if (quantity === null || quantity <= 0) return { ok: false, reason: "invalid_quantity" };
  if (minimum === null || minimum <= 0 || step === null || step <= 0 || stock === null || stock < 0 || unitPricePence === null || unitPricePence <= 0) return { ok: false, reason: "invalid_configuration" };
  if (quantity < minimum) return { ok: false, reason: "below_minimum" };
  if (quantity > stock) return { ok: false, reason: "insufficient_stock" };
  if ((quantity - minimum) % step !== 0) return { ok: false, reason: "invalid_step" };
  const totalPence = lineTotalPence(unitPricePence, quantity);
  if (totalPence === null) return { ok: false, reason: "invalid_quantity" };
  return { ok: true, quantityScaled: quantity, quantity: formatQuantity(quantity), unit, unitPricePence, unitPrice: unitPricePence / 100, lineTotalPence: totalPence, lineTotal: totalPence / 100 };
}

module.exports = { QUANTITY_SCALE, SUPPORTED_UNITS, formatQuantity, isSupportedUnit, lineTotalPence, parsePence, parseQuantity, validateCustomQuantity };
