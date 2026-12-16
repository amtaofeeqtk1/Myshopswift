"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const V=require("../product-variations");

const product={id:7,name:"Beans",price:6.99,available:true,brands:[],variations:[
  {id:"small",label:"1.5kg",size:"1.5kg",price:6.99,stock:5,sku:"BEANS-S",enabled:true,available:true},
  {id:"large",label:"4kg",size:"4kg",price:15.99,stock:2,sku:"BEANS-L",enabled:true,available:true},
  {id:"disabled",label:"Legacy pack",price:12,stock:9,sku:"",enabled:false,available:false}
]};

test("variation normalization supports flexible labels, SKU, price, stock, and enabled state",()=>{
  assert.deepEqual(V.normalizeVariations(product.variations,"Beans").map(v=>[v.label,v.size,v.price,v.stock,v.sku,v.enabled,v.available]),[
    ["1.5kg","1.5kg",6.99,5,"BEANS-S",true,true],["4kg","4kg",15.99,2,"BEANS-L",true,true],["Legacy pack","Legacy pack",12,9,"",false,false]
  ]);
  for(const invalid of [null,{},[{id:"x",label:"",price:1,stock:1}],[{id:"x",label:"S",price:-1,stock:1}],[{id:"x",label:"S",price:1.001,stock:1}],[{id:"x",label:"S",price:1,stock:-1}],[{id:"x",label:"S",price:1,stock:1},{id:"x",label:"M",price:2,stock:1}]])assert.throws(()=>V.normalizeVariations(invalid,"Beans"));
});

test("legacy products keep base-price checkout, while variant products require an active selected option",()=>{
  assert.deepEqual(V.calculateVariationPrice({id:1,name:"Rice",price:3.49}, {qty:2}),{ok:true,price:3.49,variation:null});
  assert.equal(V.calculateVariationPrice(product,{qty:1}).reason,"variation_required");
  assert.equal(V.calculateVariationPrice(product,{qty:1,variationId:"not-real"}).reason,"variation_invalid");
  assert.equal(V.calculateVariationPrice(product,{qty:1,variationId:"disabled"}).reason,"variation_unavailable");
  assert.equal(V.calculateVariationPrice(product,{qty:3,variationId:"large"}).reason,"insufficient_stock");
  assert.equal(V.calculateVariationPrice({id:1,name:"Rice",price:3.49},{qty:1,variationId:"small"}).reason,"unexpected_variation");
  assert.equal(V.calculateVariationPrice(product,{qty:1,variationId:"large"}).price,15.99);
});

test("order snapshots use catalogue prices and labels, not submitted price, SKU, or label",()=>{
  const result=V.prepareOrderLineItems([product],[
    {productId:7,variationId:"small",qty:2,price:0.01,sku:"FORGED",variationLabel:"Fake"},
    {productId:7,variationId:"large",qty:1,price:999}
  ]);
  assert.equal(result.ok,true);
  assert.deepEqual(result.items.map(i=>[i.variationId,i.variationLabel,i.sku,i.price,i.qty]),[["small","1.5kg","BEANS-S",6.99,2],["large","4kg","BEANS-L",15.99,1]]);
  assert.equal(V.prepareOrderLineItems([product],[{productId:7,variationId:"small",qty:1,price:0.01,sku:"FORGED",variationLabel:"Fake"}]).ok,true);
  assert.equal(V.prepareOrderLineItems([{...product,brands:["Golden"]}],[{productId:7,variationId:"small",qty:1}]).reason,"brand_required");
});

test("stock reservations aggregate duplicate lines, reject oversells, and restore order snapshots",()=>{
  const rows=JSON.parse(JSON.stringify([product]));
  const failed=V.decrementVariationStock(rows,[{productId:7,variationId:"large",qty:2},{productId:7,variationId:"large",qty:1}]);
  assert.equal(failed.ok,false);
  assert.equal(rows[0].variations[1].stock,2,"failed validation does not partially mutate stock");
  const reserved=V.decrementVariationStock(rows,[{productId:7,variationId:"small",qty:2},{productId:7,variationId:"small",qty:1}]);
  assert.equal(reserved.ok,true);assert.equal(rows[0].variations[0].stock,2);
  V.restoreVariationStock(rows,[{productId:7,variationId:"small",qty:3},{productId:7,variationId:"removed",qty:1}]);
  assert.equal(rows[0].variations[0].stock,5);
});

test("Stripe test checkout line items total the authoritative variation order and delivery",()=>{
  const items=V.prepareOrderLineItems([product],[{productId:7,variationId:"small",qty:2},{productId:7,variationId:"large",qty:1}]).items;
  const stripe=V.stripeLineItemsForOrder(items,{deliveryFee:5.99,amountDue:35.96});
  assert.deepEqual(stripe.map(i=>[i.price_data.unit_amount,i.quantity,i.price_data.product_data.name]),[[699,2,"Beans — 1.5kg"],[1599,1,"Beans — 4kg"],[599,1,"Delivery"]]);
  assert.equal(stripe.reduce((n,i)=>n+i.price_data.unit_amount*i.quantity,0),3596);
  const discounted=V.stripeLineItemsForOrder(items,{newsletterDiscount:2,pointsUsed:500,pointsValue:5,amountDue:31.76,deliveryFee:5.99});
  assert.equal(discounted.length,1);assert.equal(discounted[0].price_data.unit_amount,3176);
});
