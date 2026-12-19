"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const Q = require("../custom-quantity");

const config = { enabled: true, unit: "kg", unitPrice: "2.50", stockQuantity: "4.000", minQuantity: "0.250", stepQuantity: "0.125" };

test("custom quantities parse exactly to thousandths and reject excess precision", () => {
  assert.equal(Q.parseQuantity("0.375"), 375);
  assert.equal(Q.parseQuantity(1.2), 1200);
  for (const invalid of ["0.0001", "1.2345", "1e-3", "-1", "1.", "", NaN, Infinity]) assert.equal(Q.parseQuantity(invalid), null);
});

test("custom quantity enforces unit, minimum, step, stock and positive database price", () => {
  assert.equal(Q.validateCustomQuantity(config, { qty: "0.375", unit: "kg" }).ok, true);
  assert.deepEqual(Q.SUPPORTED_UNITS, ["kg", "g", "litre", "ml", "metre", "cm", "lb", "oz"]);
  for (const unit of ["KG", " kg ", "stone", "pounds"]) {
    assert.equal(Q.isSupportedUnit(unit), false);
    assert.equal(Q.validateCustomQuantity({ ...config, unit }, { qty: "0.375", unit }).reason, "unsupported_unit");
  }
  assert.equal(Q.validateCustomQuantity(config, { qty: "0.375", unit: " kg " }).reason, "invalid_unit");
  assert.equal(Q.validateCustomQuantity(config, { qty: "0.125", unit: "kg" }).reason, "below_minimum");
  assert.equal(Q.validateCustomQuantity(config, { qty: "0.300", unit: "kg" }).reason, "invalid_step");
  assert.equal(Q.validateCustomQuantity(config, { qty: "4.125", unit: "kg" }).reason, "insufficient_stock");
  assert.equal(Q.validateCustomQuantity(config, { qty: "0.375", unit: "g" }).reason, "invalid_unit");
  assert.equal(Q.validateCustomQuantity({ ...config, unitPrice: "0.00" }, { qty: "0.375", unit: "kg" }).reason, "invalid_configuration");
});

test("custom line totals use integer pence and nearest-penny half-up rounding", () => {
  const priced = Q.validateCustomQuantity(config, { qty: "0.375", unit: "kg" });
  assert.equal(priced.lineTotalPence, 94);
  assert.equal(priced.lineTotal, 0.94);
  assert.equal(Q.lineTotalPence(1, 500), 1);
  assert.equal(Q.lineTotalPence(1, 499), 0);
});
