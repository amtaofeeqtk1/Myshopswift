const {test}=require('node:test');
const assert=require('node:assert/strict');
const {sanitizeOrderAddress}=require('../order-address');

test('order address keeps the four optional delivery instructions with trimming and safe length limits',()=>{
  const result=sanitizeOrderAddress({
    line1:'  12 Market Road  ',
    accessCode:'  GATE 123  ',
    deliveryNote:'  Call when outside  ',
    deliveryPreference:'  Leave with reception  ',
    additionalInstructions:'  Use side entrance  ',
    unexpectedPrivateField:'must not be stored'
  });
  assert.deepEqual(result,{
    line1:'12 Market Road',
    accessCode:'GATE 123',
    deliveryNote:'Call when outside',
    deliveryPreference:'Leave with reception',
    additionalInstructions:'Use side entrance'
  });
});

test('order address drops non-text values and bounds long instructions',()=>{
  const result=sanitizeOrderAddress({accessCode:123,deliveryNote:'x'.repeat(500)});
  assert.deepEqual(result,{deliveryNote:'x'.repeat(300)});
  assert.deepEqual(sanitizeOrderAddress(null),{});
  assert.deepEqual(sanitizeOrderAddress([]),{});
});
