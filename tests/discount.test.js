"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const vm=require("node:vm");

const html=fs.readFileSync("public/index.html","utf8");
const helperLine=html.split(/\r?\n/).find(line=>line.trim().startsWith("function discountPercent("));
assert.ok(helperLine,"website discount calculator is present");
const websiteDiscountPercent=vm.runInNewContext(`(${helperLine.trim().replace(/^function /,"function ")})`);
const productDiscountLine=html.split(/\r?\n/).find(line=>line.trim().startsWith("function productDiscount("));
assert.ok(productDiscountLine,"website product discount selector is present");
const websiteProductDiscount=vm.runInNewContext(`(${productDiscountLine.trim().replace(/^function /,"function ")})`,{discountPercent:websiteDiscountPercent});

test("website discount calculation matches the approved examples",()=>{
  assert.equal(websiteDiscountPercent(4.99,3.69),26);
  assert.equal(websiteDiscountPercent(10,8.3),17);
  assert.equal(websiteDiscountPercent(10,7),30);
});

test("website hides a discount for missing, invalid, equal, reversed, or zero prices",()=>{
  for(const [was,current] of [[undefined,2],[null,2],["",2],[0,2],[2,0],[2,2],[1,2],["invalid",1],[100,99.8]])
    assert.equal(websiteDiscountPercent(was,current),null,`invalid discount ${was} / ${current}`);
});

test("website does not apply a product-level was-price to products with variations",()=>{
  assert.equal(websiteProductDiscount({old:4.99,price:3.69}),26);
  assert.equal(websiteProductDiscount({old:4.99,price:3.69,variations:[{id:"large",price:3.69,stock:4}]}),null);
});

test("website product cards and product details render original price, current price, and badge only for valid discounts",()=>{
  assert.match(html,/function productDiscount\(p\)\{return Array\.isArray\(p\.variations\)&&p\.variations\.length\?null:discountPercent\(p\.old,p\.price\);\}/);
  assert.match(html,/class="discount-badge">\$\{discount\}% OFF/);
  assert.match(html,/class="price-old">\$\{fmt\(p\.old\)\}/);
  assert.match(html,/function updatePoPriceDisplay\(\)/);
  assert.match(html,/badge\.textContent=`\$\{percent\}% OFF`/);
  assert.match(html,/function productPriceMarkup\(p\)/);
});
