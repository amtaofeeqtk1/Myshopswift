const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createEnv}=require('./helpers/app-harness');

const search= 'Search products, brands or categories...';

test('Home searches live backend catalogue data by name, category and description without extra requests',async()=>{
  const e=await createEnv().start();
  const requests=e.calls.filter(p=>p==='/api/products').length;
  assert.equal(requests,1,'catalogue loaded once from the backend');

  await e.type(search,'basmati');
  assert.ok(e.hasText('Basmati Rice, 2kg'));
  assert.equal(e.byLabel('Search result Local Rice, 5kg').length,0);
  assert.equal(e.byLabel('Search result Basmati Rice, 2kg').length,1);
  await e.type(search,'gadgets');
  assert.ok(e.hasText('Power Bank'));
  assert.ok(e.hasText('Earbuds'));
  assert.equal(e.calls.filter(p=>p==='/api/products').length,requests,'typing filters locally without repeating requests');

  await e.type(search,'no-such-product');
  assert.ok(e.hasText('No products match'));
  await e.press(e.byLabel('Clear search')[0]);
  assert.ok(e.hasText('SHOP BY CATEGORY'));
  assert.ok(e.hasText('TODAY’S FAST PICKS'));
});

test('Home search result opens its matching product details',async()=>{
  const e=await createEnv().start();
  await e.type(search,'millet');
  const result=e.findAll(n=>n.type==='TouchableOpacity'&&e.text(n).includes('Millet, 1kg'))[0];
  await e.press(result);
  assert.equal(e.screen(),'Product');
  assert.ok(e.hasText('Millet, 1kg'));
});

test('catalogue search indicates loading, reports backend errors and retries cleanly',async()=>{
  const e=createEnv();
  let rejectRequest;
  e.catalogueRequest=()=>new Promise((_,reject)=>{rejectRequest=reject});
  await e.start();
  await e.type(search,'earbuds');
  assert.ok(e.hasText('Loading products…'));
  rejectRequest(new Error('Server unavailable'));
  await e.settle();
  assert.ok(e.hasText('Server unavailable'));

  e.catalogueRequest=null;
  await e.pressText('Retry loading catalogue');
  await e.type(search,'earbuds');
  assert.ok(e.hasText('Earbuds'));
});
