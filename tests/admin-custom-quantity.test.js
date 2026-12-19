"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");
const Q=require("../public/assets/custom-quantity-admin");

const make=(values={})=>({enabled:true,unit:"kg",unitPrice:2.5,stockQuantity:12.5,minQuantity:0.25,stepQuantity:0.125,_raw:{priceText:"2.50",stockText:"12.500",minimumText:"0.250",stepText:"0.125"},...values});

test("admin accepts valid fractional quantity settings and common measurement units",()=>{
  assert.equal(Q.validate(make()),null);
  for(const unit of Q.UNITS)assert.equal(Q.validate(make({unit})),null);
});

test("admin rejects price zero, unsupported units, negative stock and invalid minimum or increment",()=>{
  assert.match(Q.validate(make({unitPrice:0,_raw:{...make()._raw,priceText:"0"}})),/greater than/);
  assert.match(Q.validate(make({unit:"case"})),/measurement unit/);
  assert.match(Q.validate(make({stockQuantity:-1,_raw:{...make()._raw,stockText:"-1"}})),/stock/);
  assert.match(Q.validate(make({minQuantity:0,_raw:{...make()._raw,minimumText:"0"}})),/minimum/);
  assert.match(Q.validate(make({stepQuantity:0,_raw:{...make()._raw,stepText:"0"}})),/increment/);
});

test("admin rejects more than three quantity decimals and more than two price decimals",()=>{
  for(const field of ["stockText","minimumText","stepText"]){
    const raw={...make()._raw,[field]:"0.1234"};
    assert.notEqual(Q.validate(make({_raw:raw})),null,field);
  }
  assert.notEqual(Q.validate(make({unitPrice:1.234,_raw:{...make()._raw,priceText:"1.234"}})),null);
  assert.notEqual(Q.validate(make({unitPrice:100000000,_raw:{...make()._raw,priceText:"100000000"}})),null,"unit price must fit the migration column");
  assert.notEqual(Q.validate(make({stockQuantity:1000000000,_raw:{...make()._raw,stockText:"1000000000"}})),null,"stock must fit the migration column");
});

test("ordinary edits keep saved custom settings and fixed variations without setting the edit flag",()=>{
  const prior={id:4,variations:[{id:19,size:"S"}],customQuantity:{enabled:false,unit:"kg",unitPrice:2.5,stockQuantity:3.125,minQuantity:0.25,stepQuantity:0.125}};
  assert.equal(Q.applyEdited(prior,null,false),prior);
  assert.equal(prior.customQuantity.stockQuantity,3.125);
  assert.equal(prior.variations[0].size,"S");
  assert.equal(prior.customQuantityEdited,undefined);
});

test("explicit create, edit, disable and re-enable set only the pending custom edit flag and retain stock",()=>{
  const original={id:7,variations:[{id:21,size:"M"}]};
  const created=Q.applyEdited(original,make(),true);
  assert.equal(created.customQuantityEdited,true);
  assert.equal(created.customQuantity.enabled,true);
  const disabled=Q.applyEdited(created,{...created.customQuantity,enabled:false},true);
  assert.equal(disabled.customQuantity.enabled,false);
  assert.equal(disabled.customQuantity.stockQuantity,12.5);
  const reenabled=Q.applyEdited(disabled,{...disabled.customQuantity,enabled:true},true);
  assert.equal(reenabled.customQuantity.enabled,true);
  assert.equal(reenabled.customQuantity.stockQuantity,12.5);
  assert.equal(reenabled.variations[0].size,"M");
});

test("admin page includes the custom settings controls and its inline scripts parse",()=>{
  const html=fs.readFileSync(path.join(__dirname,"../public/admin.html"),"utf8");
  for(const id of ["pHasCustomQuantity","pCustomUnit","pCustomUnitPrice","pCustomStock","pCustomMinimum","pCustomStep"])assert.match(html,new RegExp(`id=[\"']${id}[\"']`),id);
  const inline=[...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(match=>match[1]).filter(code=>code.trim());
  assert.ok(inline.length,"expected admin inline JavaScript");
  inline.forEach((code,index)=>new vm.Script(code,{filename:`admin-inline-${index+1}.js`}));
  assert.match(html,/if\(customQuantityEdited\)\{ Object\.assign\(p,customQuantityAdmin\.applyEdited\(p,customQuantity,true\)\); \}/);
});
