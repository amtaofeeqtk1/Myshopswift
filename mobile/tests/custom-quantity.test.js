const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const Module=require('node:module');
const path=require('node:path');
const ts=require('typescript');
const filename=path.resolve(__dirname,'../src/customQuantity.ts');
const loaded=new Module(filename,module);loaded.filename=filename;loaded.paths=module.paths;
loaded._compile(ts.transpileModule(fs.readFileSync(filename,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText,filename);
const Q=loaded.exports;
const CONFIG={enabled:true,unit:'kg',unitPrice:3.49,stockQuantity:8,minQuantity:0.5,stepQuantity:0.5};

test('mobile parses quantities to thousandths and rejects precision beyond three decimals',()=>{
  assert.equal(Q.parseQuantityScaled('0.5'),500);assert.equal(Q.parseQuantityScaled('1.125'),1125);
  for(const value of ['1.0001','1.','-1','1e2','  '])assert.equal(Q.parseQuantityScaled(value),null,`${value} rejected`);
  assert.equal(Q.validateCustomQuantity(CONFIG,'0').reason,'invalid_quantity');
  assert.equal(Q.formatQuantityScaled(1500),'1.5');
});
test('custom quantity validates positive values, minimum, increment, stock and current unit price',()=>{
  assert.equal(Q.validateCustomQuantity(CONFIG,'0.5').ok,true);
  assert.deepEqual(Q.SUPPORTED_CUSTOM_QUANTITY_UNITS,['kg','g','litre','ml','metre','cm','lb','oz']);
  for(const unit of ['KG',' kg ','stone'])assert.equal(Q.validateCustomQuantity({...CONFIG,unit},'0.5').reason,'unsupported_unit');
  assert.equal(Q.validateCustomQuantity(CONFIG,'1.5').ok,true);
  assert.equal(Q.validateCustomQuantity(CONFIG,'0.25').reason,'below_minimum');
  assert.equal(Q.validateCustomQuantity(CONFIG,'1.2').reason,'invalid_step');
  assert.equal(Q.validateCustomQuantity(CONFIG,'8.5').reason,'insufficient_stock');
  assert.equal(Q.validateCustomQuantity(CONFIG,'0.5').lineTotalPence,175);
  assert.equal(Q.validateCustomQuantity({...CONFIG,unitPrice:0},'0.5').ok,false);
});
test('custom line totals round each line to a penny with integer scaled arithmetic',()=>{
  assert.equal(Q.customLineTotalPence(699,500),350);
  assert.equal(Q.customLineTotalPence(349,1500),524);
  assert.equal(Q.customLineTotalPence(350,1500),525);
});
