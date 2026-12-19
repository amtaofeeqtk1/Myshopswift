const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const Module=require('node:module');
const path=require('node:path');
const ts=require('typescript');
const secureStub={getItemAsync:async()=>null,setItemAsync:async()=>{},deleteItemAsync:async()=>{}};
const filename=path.resolve(__dirname,'../src/cartStorage.ts');
const loaded=new Module(filename,module);loaded.filename=filename;loaded.paths=module.paths;
const originalLoad=Module._load;
Module._load=function(request,parent,isMain){if(request==='expo-secure-store')return secureStub;return originalLoad.apply(this,arguments)};
try{loaded._compile(ts.transpileModule(fs.readFileSync(filename,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,esModuleInterop:true}}).outputText,filename)}finally{Module._load=originalLoad}
const {loadCart,saveCart}=loaded.exports;
const adapter=()=>{const values=new Map();return{values,getItemAsync:async key=>values.has(key)?values.get(key):null,setItemAsync:async(key,value)=>{values.set(key,value)},deleteItemAsync:async key=>{values.delete(key)}}};

test('basket survives a simulated app restart, including custom and fixed variation metadata',async()=>{
  const storage=adapter(),basket=[
    {lineId:'a',productId:1,qty:2},
    {lineId:'b',productId:2,variationId:'large',size:'4kg',qty:1},
    {lineId:'c',productId:3,purchaseMode:'custom_quantity',customUnit:'kg',qty:'1.5',note:'pack separately'}
  ];
  await saveCart(basket,storage);assert.deepEqual(await loadCart(storage),basket);
});
test('basket persistence writes large baskets in chunks and ignores corrupt stored records',async()=>{
  const storage=adapter(),basket=Array.from({length:90},(_,i)=>({lineId:String(i),productId:i+1,qty:1,note:'Long note '.repeat(20)}));
  await saveCart(basket,storage);assert.ok(storage.values.size>2,'manifest plus multiple chunks stored');assert.equal((await loadCart(storage)).length,90);
  storage.values.set('myshopswift-cart-v1-active','not json');assert.deepEqual(await loadCart(storage),[]);
});
test('secure storage read failures are surfaced so the app cannot overwrite a saved basket with an empty one',async()=>{
  const storage=adapter();storage.getItemAsync=async()=>{throw new Error('key store unavailable')};
  await assert.rejects(loadCart(storage),/key store unavailable/);
});
