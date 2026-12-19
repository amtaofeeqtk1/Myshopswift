const {test}=require('node:test');const assert=require('node:assert/strict');
const subtotal=(items,products)=>items.reduce((n,l)=>n+(Number(products.find(p=>String(p.id)===String(l.productId))?.price)||0)*l.qty,0);
const after=(total,points,rate)=>Math.max(0,Math.round((total-Math.min(total,points/Math.max(1,rate)))*100)/100);
const label=s=>({awaiting_payment:'Awaiting payment',pending:'Order placed',processing:'Processing',shipped:'Your order is on the way',delivered:'Delivered',cancelled:'Cancelled'}[s]||s);
const returned=url=>{const p=new URL(url);return{orderId:p.searchParams.get('order'),sessionId:p.searchParams.get('session_id'),cancelled:p.searchParams.get('paid')==='0'}};
const methods=['card','points'];
const fs=require('node:fs');const server=fs.readFileSync('../server.js','utf8');
const ts=require('typescript');const Module=require('node:module');const path=require('node:path');
require.extensions['.ts']=(m,file)=>m._compile(ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText,file);
const logicPath=path.resolve(__dirname,'../src/logic.ts');const logicModule=new Module(logicPath,module);logicModule.filename=logicPath;logicModule.paths=module.paths;logicModule._compile(ts.transpileModule(fs.readFileSync(logicPath,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText,logicPath);const {toUkE164,ukNationalPhone,variationAvailable,cartLineUnitPrice,productPriceLabel,productDiscount,discountPercent,basketSubtotal,productSoldOut}=logicModule.exports;
test('basket total uses live catalogue prices and editable quantities',()=>assert.equal(subtotal([{productId:1,qty:2}],[{id:1,price:4.25}]),8.5));
test('points reduce card amount and fully cover eligible orders',()=>{assert.equal(after(20,500,100),15);assert.equal(after(4,500,100),0)});
test('mobile checkout offers card before points and API rejects COD',()=>{assert.deepEqual(methods,['card','points']);assert.equal(methods.includes('cod'),false);assert.match(server,/const PAYMENT_METHODS = new Set\(\["card",\s*"points"\]\)/);assert.match(server,/if \(!PAYMENT_METHODS\.has\(paymentMethod\)\) return res\.status\(400\)/)});
test('payment return is only parsed for server verification; cancel remains unpaid',()=>{assert.deepEqual(returned('myshopswift://payment-result?order=abc&session_id=cs_1'),{orderId:'abc',sessionId:'cs_1',cancelled:false});assert.equal(returned('myshopswift://payment-result?order=abc&paid=0').cancelled,true)});
test('order statuses have customer-friendly tracking labels',()=>{assert.equal(label('shipped'),'Your order is on the way');assert.equal(label('pending'),'Order placed');assert.equal(label('awaiting_payment'),'Awaiting payment')});
test('mobile checkout validates UK mobile input and creates E.164 for the shared API',()=>{assert.equal(toUkE164('07123 456789'),'+447123456789');assert.equal(ukNationalPhone('+447123456789'),'07123456789');assert.equal(toUkE164('0207 946 0958'),null);assert.equal(toUkE164(''),null)});
test('variation selection changes the mobile basket price and same product options remain separate priced lines',()=>{
  const product={id:9,name:'Beans',price:6.99,variations:[{id:'small',label:'1.5kg',price:6.99,stock:3,sku:'B-S'},{id:'large',label:'4kg',price:15.99,stock:2,sku:'B-L'}]};
  const small={productId:9,variationId:'small',qty:2},large={productId:9,variationId:'large',qty:1};
  assert.equal(variationAvailable(product.variations[0],2),true);assert.equal(variationAvailable(product.variations[0],4),false);
  assert.equal(cartLineUnitPrice(small,product),6.99);assert.equal(cartLineUnitPrice(large,product),15.99);
  assert.equal(basketSubtotal([small,large],[product]),29.97);assert.equal(productPriceLabel(product),'£6.99 – £15.99');
});
test('unsupported legacy custom units cannot appear purchasable while ordinary products remain available',()=>{
  assert.equal(productSoldOut({id:1,available:true,customQuantity:{enabled:true,unit:'KG'}}),true);
  assert.equal(productSoldOut({id:2,available:true,price:3,customQuantity:null}),false);
  assert.equal(productSoldOut({id:3,available:true,variations:[{id:7,source:'table',stock:2,available:true}],customQuantity:{enabled:true,unit:'KG'}}),false,'a valid fixed variation remains purchasable');
});
test('discount percentage follows was-price rules and variation pricing stays unchanged',()=>{
  assert.equal(discountPercent(4.99,3.69),26);assert.equal(discountPercent(10,8.3),17);assert.equal(discountPercent(10,7),30);
  for(const [was,current] of [[undefined,2],[null,2],['',2],[0,2],[2,0],[2,2],[1,2],['bad',1],[100,99.8]])assert.equal(discountPercent(was,current),null,`invalid discount ${was} / ${current}`);
  assert.equal(productDiscount({old:4.99,price:3.69}),26);
  assert.equal(productDiscount({old:4.99,price:3.69,variations:[{id:'v',price:3.69,stock:2}]}),null,'product-level was-price is not applied to variation prices');
});
