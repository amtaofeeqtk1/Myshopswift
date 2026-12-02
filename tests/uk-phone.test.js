const { test } = require("node:test");
const assert = require("node:assert/strict");
const { normaliseUkCheckoutPhone } = require("../uk-phone");

test("UK national mobile numbers are stored as E.164", () => {
  assert.equal(normaliseUkCheckoutPhone("07123 456789"), "+447123456789");
  assert.equal(normaliseUkCheckoutPhone("+447123456789"), "+447123456789");
});

test("checkout rejects empty, malformed, and non-UK numbers", () => {
  for (const value of ["", "07123", "06123 456789", "+14155552671", "abc07123456789"]) {
    assert.equal(normaliseUkCheckoutPhone(value), null, value);
  }
  assert.equal(normaliseUkCheckoutPhone(undefined), null);
});
