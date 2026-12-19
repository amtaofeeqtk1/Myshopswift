"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");
const Q=require("../public/assets/custom-quantity");

const config={enabled:true,unit:"kg",unitPrice:"2.50",stockQuantity:"4.000",minQuantity:"0.250",stepQuantity:"0.125"};

test("storefront parses decimal quantities without rounding and formats cart quantities",()=>{
  assert.equal(Q.parseQuantity("0.5"),500);
  assert.equal(Q.parseQuantity("1"),1000);
  assert.equal(Q.parseQuantity("1.5"),1500);
  assert.equal(Q.formatQuantity(1500),"1.5");
  for(const invalid of ["0.0001","1.2345","1e-3","-0.5",""])assert.equal(Q.parseQuantity(invalid),null);
});

test("storefront validates minimum, increment and stock and calculates rounded line totals in pence",()=>{
  assert.deepEqual(Q.SUPPORTED_UNITS,["kg","g","litre","ml","metre","cm","lb","oz"]);
  for(const unit of ["KG"," kg ","stone"])assert.equal(Q.validate({...config,unit},"0.375").reason,"unsupported_unit");
  assert.equal(Q.validate(config,"0.375").ok,true);
  assert.equal(Q.validate(config,"0.125").reason,"below_minimum");
  assert.equal(Q.validate(config,"0.300").reason,"invalid_step");
  assert.equal(Q.validate(config,"4.125").reason,"insufficient_stock");
  assert.equal(Q.validate(config,"0.375",250).reason,"insufficient_stock");
  assert.equal(Q.validate(config,"0.375").lineTotalPence,94);
  assert.equal(Q.lineTotalPence(1,500),1);
  const lines=["0.375","0.5","1"].map(qty=>({qty}));
  assert.equal(Q.sumLineTotalPence(lines,line=>Q.lineTotalPence(250,Q.parseQuantity(line.qty))),469);
});

test("cart matching keeps ordinary, fixed variation and custom purchasing as distinct modes",()=>{
  const standard={productId:7,qty:1},variation={productId:7,variationId:12,qty:1},custom={productId:7,purchaseMode:"custom_quantity",customUnit:"kg",qty:"0.5"};
  assert.equal(Q.samePurchaseMode(standard,{productId:7}),true);
  assert.equal(Q.samePurchaseMode(variation,{productId:7,variationId:12}),true);
  assert.equal(Q.samePurchaseMode(custom,{productId:7,purchaseMode:"custom_quantity"}),true);
  assert.equal(Q.samePurchaseMode(standard,variation),false);
  assert.equal(Q.samePurchaseMode(standard,custom),false);
  assert.equal(Q.samePurchaseMode(variation,custom),false);
});

test("custom quantity lines remain separate and are not merged into a different purchasing choice",()=>{
  const custom={productId:7,purchaseMode:"custom_quantity",customUnit:"kg",qty:"0.5"};
  assert.equal(Q.findMergeableLine([custom],{productId:7,purchaseMode:"custom_quantity",customUnit:"kg"}),undefined);
  assert.equal(Q.findMergeableLine([custom],{productId:7,purchaseMode:"standard"}),undefined);
  const fixed={productId:7,variationId:12,qty:1};
  assert.equal(Q.findMergeableLine([fixed],{productId:7,purchaseMode:"variation",variationId:12}),fixed);
});

test("checkout payload carries custom unit and quantity, but never client price or stock",()=>{
  const payload=Q.checkoutItemPayload({productId:7,purchaseMode:"custom_quantity",customUnit:"kg",qty:"0.375",price:0.01,stock:999,brand:"",replacement:"refund",note:"trim"});
  assert.deepEqual(payload,{productId:7,qty:"0.375",purchaseMode:"custom_quantity",unit:"kg",brand:"",replacement:"refund",note:"trim"});
  assert.equal("price" in payload,false);assert.equal("stock" in payload,false);
  assert.deepEqual(Q.checkoutItemPayload({productId:8,qty:2,variationId:12}),{productId:8,qty:2,variationId:12,brand:"",replacement:"",note:""});
  assert.deepEqual(Q.checkoutItemPayload({productId:9,qty:1}),{productId:9,qty:1,brand:"",replacement:"",note:""});
});

test("AI cart bridge rejects products requiring custom quantity selection",()=>{
  assert.match(Q.assistantCustomQuantityRejection({name:"Beans",customQuantity:{enabled:true}}),/choose a custom quantity/i);
  assert.equal(Q.assistantCustomQuantityRejection({name:"Rice",customQuantity:{enabled:false}}),null);
});

test("storefront wires selection, editable cart lines, catalogue refresh, checkout and assistant guard",()=>{
  const html=fs.readFileSync(path.join(__dirname,"../public/index.html"),"utf8");
  for(const id of ["poPurchaseMode","poCustomQuantityInput","poCustomQuantityInfo","poCustomQuantityError"])assert.match(html,new RegExp(`id=[\"']${id}[\"']`),id);
  assert.match(html,/assets\/custom-quantity\.js/);
  assert.match(html,/refreshLiveCatalogue[\s\S]*?renderCart\(\)/);
  assert.match(html,/openProductOptions\(line\.productId, line\.lineId\)/);
  assert.match(html,/function removeItem\(lineId\)/);
  assert.match(html,/const items = cart\.map\(CustomQuantity\.checkoutItemPayload\)/);
  assert.match(html,/CustomQuantity\.assistantCustomQuantityRejection\(p\)/);
  assert.match(html,/CustomQuantity\.isSupportedUnit\(c\.unit\)/);
  const inline=[...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(m=>m[1]).filter(code=>code.trim());
  inline.forEach((code,index)=>new vm.Script(code,{filename:`storefront-inline-${index+1}.js`}));
});
