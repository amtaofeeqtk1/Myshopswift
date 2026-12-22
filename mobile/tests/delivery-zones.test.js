const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createEnv}=require('./helpers/app-harness');
const waitForEstimate=async e=>{await new Promise(resolve=>setTimeout(resolve,400));await e.settle();};

test('checkout updates zone fees and stops orders for uncovered postcodes',async()=>{
  const e=await createEnv({user:true}).start();
  e.deliveryRequest=async path=>{
    const postcode=new URL(path,'https://example.test').searchParams.get('postcode');
    if(postcode==='E1 6AN')return {available:true,deliveryFee:4.5,zone:{name:'East'}};
    throw new Error('Delivery is not currently available to this postcode.');
  };
  await e.tab('Shop');await e.press(e.byLabel('Product Power Bank')[0]);
  await e.pressText('Add to basket · £17.99');await e.pressText('Continue to checkout');
  await e.type('Postcode','E1 6AN');await waitForEstimate(e);
  assert.ok(e.hasText('Delivery zone: East'));assert.ok(e.hasText('£4.50'));
  await e.type('Postcode','N1 1AA');await waitForEstimate(e);
  assert.ok(e.hasText('Delivery is not currently available'));
  await e.pressText('Pay by Card');assert.equal(e.orderPayload,null);
});
