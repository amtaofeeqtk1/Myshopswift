const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createEnv,PRODUCTS}=require('./helpers/app-harness');

const config={enabled:true,unit:'kg',unitPrice:3.49,stockQuantity:5,minQuantity:0.5,stepQuantity:0.25};
const beans={id:7,name:'Loose Beans',cat:'Grains',price:3.49,description:'Sold by weight',brands:[],available:true,customQuantity:config};
const beansWithOptions={...beans,id:8,name:'Beans with packs',variations:[{id:'small',label:'1.5kg',price:6.99,stock:4,source:'table'},{id:'large',label:'4kg',price:15.99,stock:2,source:'table'}]};
const hasText=(e,text)=>e.findAll(n=>n.type==='Text').some(n=>e.text(n).includes(text));
const openProduct=async(e,name)=>{await e.tab('Shop');await e.press(e.byLabel(`Product ${name}`)[0]);assert.equal(e.screen(),'Product')};
const enterCustom=async(e,quantity)=>{await e.type(`e.g. ${config.minQuantity}`,quantity)};

test('ordinary Add to Basket and fixed variation purchasing remain functional',async()=>{
  const e=await createEnv().start();await openProduct(e,'Power Bank');
  await e.pressText('Add to basket · £17.99');assert.equal(e.screen(),'Basket');assert.ok(hasText(e,'Power Bank'));assert.ok(hasText(e,'£17.99'));
  const v=await createEnv({products:[beansWithOptions]}).start();await openProduct(v,'Beans with packs');
  assert.equal(v.byLabel('Buy a custom quantity').length,1);await v.press(v.byLabel('4kg, £15.99')[0]);
  await v.pressText('Add to basket · £15.99');assert.ok(hasText(v,'4kg: £15.99 each'));assert.ok(hasText(v,'£15.99'));
});

test('custom quantity choice displays unit, price, stock, minimum, and increment; validates precision, minimum, step, and stock',async()=>{
  const e=await createEnv({products:[beans]}).start();await openProduct(e,'Loose Beans');
  assert.ok(hasText(e,'Unit: kg · Price: £3.49 per kg'));assert.ok(hasText(e,'Available: 5 kg · Minimum: 0.5 kg · Increment: 0.25 kg'));
  await enterCustom(e,'1.0001');assert.ok(hasText(e,'no more than three decimal places'));assert.equal(e.byLabel('Product unavailable').length,1);
  await enterCustom(e,'0.25');assert.ok(hasText(e,'minimum quantity is 0.5 kg'));
  await enterCustom(e,'1.2');assert.ok(hasText(e,'Use increments of 0.25 kg'));
  await enterCustom(e,'5.25');assert.ok(hasText(e,'exceeds available stock'));
  await enterCustom(e,'1.5');assert.ok(hasText(e,'Line total £5.24'));
  await e.pressText('Add to basket · £5.24');assert.equal(e.screen(),'Basket');assert.ok(hasText(e,'1.5 kg × £3.49 / kg'));assert.ok(hasText(e,'£5.24'));assert.ok(hasText(e,'Subtotal £5.24'));
});

test('products with fixed options and custom quantity let customers switch modes',async()=>{
  const e=await createEnv({products:[beansWithOptions]}).start();await openProduct(e,'Beans with packs');
  assert.equal(e.byLabel('Buy a fixed option')[0].props.accessibilityState.checked,true);
  await e.press(e.byLabel('Buy a custom quantity')[0]);assert.ok(hasText(e,'Increment: 0.25 kg'));
  await enterCustom(e,'0.5');await e.pressText('Add to basket · £1.75');assert.ok(hasText(e,'0.5 kg × £3.49 / kg'));
});

test('fixed variation and custom quantity purchases of the same product remain separate basket lines',async()=>{
  const e=await createEnv({products:[beansWithOptions]}).start();await openProduct(e,'Beans with packs');await e.press(e.byLabel('4kg, £15.99')[0]);await e.pressText('Add to basket · £15.99');
  await e.tab('Shop');await e.press(e.byLabel('Product Beans with packs')[0]);await e.press(e.byLabel('Buy a custom quantity')[0]);await enterCustom(e,'0.5');await e.pressText('Add to basket · £1.75');
  assert.ok(hasText(e,'4kg: £15.99 each'));assert.ok(hasText(e,'0.5 kg × £3.49 / kg'));assert.ok(hasText(e,'Subtotal £17.74'));
});

test('custom basket lines can be edited and removed while retaining correct subtotal',async()=>{
  const e=await createEnv({products:[beans]}).start();await openProduct(e,'Loose Beans');await enterCustom(e,'1');await e.pressText('Add to basket · £3.49');
  await e.press(e.byLabel('Edit quantity for Loose Beans')[0]);assert.equal(e.screen(),'Product');await enterCustom(e,'1.5');await e.pressText('Update basket item · £5.24');
  assert.ok(hasText(e,'1.5 kg × £3.49 / kg'));assert.ok(hasText(e,'Subtotal £5.24'));
  await e.pressText('Remove');assert.ok(hasText(e,'Your basket is ready for something delicious.'));
});

test('basket survives a simulated app restart and is revalidated against a refreshed catalogue',async()=>{
  const storage=new Map(),e=await createEnv({products:[beans],storage}).start();await openProduct(e,'Loose Beans');await enterCustom(e,'1.5');await e.pressText('Add to basket · £5.24');await e.settle();
  const restarted=await createEnv({user:true,products:[beans],storage}).start();await restarted.tab('Basket');assert.ok(hasText(restarted,'1.5 kg × £3.49 / kg'));
  restarted.catalogueRequest=async()=>({products:[{...beans,customQuantity:{...config,stockQuantity:1}}],categories:[{id:1,name:'Grains',image:''}]});
  await restarted.pressText('Continue to checkout');assert.equal(restarted.screen(),'Basket');assert.ok(hasText(restarted,'unavailable or has insufficient stock'));
});

test('checkout refreshes catalogue and sends custom quantity metadata without client price or stock; card flow is preserved',async()=>{
  const e=await createEnv({user:true,products:[beans]}).start();await openProduct(e,'Loose Beans');await enterCustom(e,'1.5');await e.pressText('Add to basket · £5.24');
  await e.pressText('Continue to checkout');assert.equal(e.screen(),'Checkout');await e.type('07123 456789','07123 456789');
  await e.type('Postcode','E1 6AN');await new Promise(resolve=>setTimeout(resolve,400));await e.settle();
  assert.ok(hasText(e,'£5.24'));await e.pressText('Pay by Card');await e.settle();
  assert.ok(e.orderPayload);assert.equal(e.orderPayload.paymentMethod,'card');assert.deepEqual(e.orderPayload.items,[{productId:7,qty:'1.5',purchaseMode:'custom_quantity',unit:'kg',brand:'',replacement:'',note:''}]);
  assert.equal('price' in e.orderPayload.items[0],false);assert.equal('stock' in e.orderPayload.items[0],false);
});
