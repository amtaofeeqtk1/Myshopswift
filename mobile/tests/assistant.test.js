const {test}=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs');const path=require('node:path');const Module=require('node:module');const ts=require('typescript');
function loadTs(rel){const p=path.resolve(__dirname,rel);const m=new Module(p,module);m.filename=p;m.paths=module.paths;m._compile(ts.transpileModule(fs.readFileSync(p,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2019}}).outputText,p);return m.exports}
const L=loadTs('../src/assistantLogic.ts');
const ROOT=path.resolve(__dirname,'../..');

test('what is sent: last 10 turns only, customer text trimmed and capped at 500',()=>{
  const h=Array.from({length:14},(_,i)=>({role:i%2?'assistant':'user',content:'m'+i}));
  assert.equal(L.payloadFor(h).messages.length,10);assert.equal(L.payloadFor(h).messages[9].content,'m13');
  assert.equal(L.cleanInput('   hello  '),'hello');assert.equal(L.cleanInput('x'.repeat(900)).length,500);assert.equal(L.cleanInput(null),'');
});
test('reading a reply: real cards kept, malformed/extra data dropped, max 6, history entry carries product ids',()=>{
  const card=id=>({id,name:'P'+id,category:'Grains',price:2.5,oldPrice:3,image:'a.jpg',tag:'',available:true,description:'d',brands:['X']});
  const r=L.readReply({reply:'Here you go',products:[card(1),{id:'2',name:'bad id',price:1},{id:3,name:'no price'},null,card(4),card(5),card(6),card(7),card(8),card(9)],cartActions:[{productId:4,name:'P4',quantity:2,brand:'X'},{productId:'x',quantity:1},null]});
  assert.deepEqual(r.products.map(p=>p.id),[1,4,5,6,7,8],'malformed cards dropped, capped at 6');
  assert.deepEqual(r.entry,{role:'assistant',content:'Here you go',productIds:[1,4,5,6,7,8]});
  assert.deepEqual(r.actions,[{productId:4,name:'P4',quantity:2,brand:'X'}]);
  const empty=L.readReply({});assert.deepEqual([empty.text,empty.products.length,empty.actions.length],['',0,0]);
  assert.equal(L.readReply({reply:'y'.repeat(3000)}).text.length,1400);assert.equal(L.readReply({products:'nope',cartActions:7}).products.length,0);
  assert.equal(L.readReply({products:[{...card(1),oldPrice:undefined}]}).products[0].oldPrice,null);
});
const PRODUCTS=[{id:1,name:'Rice',price:5,available:true,brands:[]},{id:2,name:'Oil',price:7,available:true,brands:['Kings','Mama Gold']},{id:3,name:'Gone',price:1,available:false,brands:[]}];
test('adding to the basket applies the same checks as the website and never trusts a price',()=>{
  const cart=[];
  assert.match(L.addLineToCart(cart,PRODUCTS,{productId:99,qty:1}).error,/no longer available/);
  assert.match(L.addLineToCart(cart,[{id:7,name:'Loose beans',price:2,available:true,customQuantity:{enabled:true}}],{productId:7,qty:1}).error,/select a custom quantity/);
  assert.match(L.addLineToCart(cart,PRODUCTS,{productId:3,qty:1}).error,/sold out/);
  for(const q of [0,51,1.5,-2,NaN,'abc'])assert.match(L.addLineToCart(cart,PRODUCTS,{productId:1,qty:q}).error,/quantity from 1 to 50/,String(q));
  assert.match(L.addLineToCart(cart,PRODUCTS,{productId:2,qty:1}).error,/select a brand/);
  assert.match(L.addLineToCart(cart,PRODUCTS,{productId:2,qty:1,brand:'Nope'}).error,/valid brand/);
  const ok=L.addLineToCart(cart,PRODUCTS,{productId:2,qty:3,brand:'kings'});
  assert.equal(ok.ok,true);assert.deepEqual(ok.cart,[{productId:2,qty:3,brand:'Kings',replacement:''}],'brand normalised to the catalogue spelling');
  assert.equal('price' in ok.cart[0],false,'no price stored: the app prices lines from its own catalogue');
  assert.equal(L.addLineToCart(cart,PRODUCTS,{productId:1,qty:2,brand:'Whatever'}).cart[0].brand,'','brand ignored for products without brands');
  assert.equal(cart.length,0,'input basket not mutated');
  assert.equal(L.addLineToCart(cart,PRODUCTS,{productId:'1',qty:2}).ok,true,'string ids from the catalogue work');
});
test('same product + brand merges into one line; different brand or a customised line stays separate',()=>{
  let c=L.addLineToCart([],PRODUCTS,{productId:2,qty:1,brand:'Kings'}).cart;
  c=L.addLineToCart(c,PRODUCTS,{productId:2,qty:2,brand:'Kings'}).cart;assert.deepEqual(c.map(l=>l.qty),[3]);
  c=L.addLineToCart(c,PRODUCTS,{productId:2,qty:1,brand:'Mama Gold'}).cart;assert.equal(c.length,2);
  const noted=[{productId:1,qty:1,brand:'',replacement:'',note:'no plastic'}];
  assert.equal(L.addLineToCart(noted,PRODUCTS,{productId:1,qty:1}).cart.length,2);
});
test('failures: what the customer is told and whether Try again is offered',()=>{
  assert.deepEqual(L.describeFailure(undefined,{},'offline'),{message:"We couldn't reach the shop just now. Check your connection and try again.",canRetry:true});
  assert.equal(L.describeFailure(undefined,{},'timeout').canRetry,true);assert.equal(L.describeFailure(undefined,{},'config').canRetry,false);
  assert.deepEqual(L.describeFailure(400,{error:'Please keep your message under 500 characters.'}),{message:'Please keep your message under 500 characters.',canRetry:false});
  assert.deepEqual(L.describeFailure(429,{error:'Slow down',code:'rate_limited'}),{message:'Slow down',canRetry:true});
  assert.equal(L.describeFailure(503,{error:'x',code:'disabled'}).disabled,true);
  assert.equal(L.describeFailure(500,null).message,'Something went wrong. Please try again.');
  assert.ok(L.failureNote('X'.repeat(300),'y').length<=180);
});
test('no AI credentials or provider calls exist anywhere in the mobile app',()=>{
  const files=['App.tsx',...fs.readdirSync(path.resolve(__dirname,'../src')).map(f=>'src/'+f)];
  for(const f of files){const t=fs.readFileSync(path.resolve(__dirname,'..',f),'utf8');
    assert.doesNotMatch(t,/OPENAI|api\.openai\.com|sk-[A-Za-z0-9]{10,}|EXPO_PUBLIC_[A-Z_]*(KEY|SECRET|TOKEN)/,f)}
  const app=fs.readFileSync(path.resolve(__dirname,'../src/api.ts'),'utf8');
  assert.match(app,/Authorization:`Bearer \$\{token\}`/,'customer session is sent as the existing Bearer token');
  const assistantFiles=['src/useAssistant.ts','src/AssistantScreen.tsx'].map(f=>fs.readFileSync(path.resolve(__dirname,'..',f),'utf8')).join('\n');
  assert.match(fs.readFileSync(path.resolve(__dirname,'../App.tsx'),'utf8'),/apiRaw\('\/api\/ai-assistant',/,'uses the existing endpoint');
  assert.doesNotMatch(assistantFiles,/fetch\(/,'screens never call the network directly');
});

// ---- contract with the REAL backend: mobile logic <-> ai-assistant/index.js (scripted fake model, seed catalogue) ----
const seed=path.join(ROOT,'data','products.json');
test('contract: replies from the real assistant backend are read correctly and drive the mobile basket',{skip:fs.existsSync(seed)?false:'data/products.json missing'},async()=>{
  const CATALOGUE=JSON.parse(fs.readFileSync(seed,'utf8'));
  const createAiAssistant=require(path.join(ROOT,'ai-assistant'));
  const script=[];const seen=[];
  const client={chat:{completions:{create:async params=>{seen.push(params);const step=script.shift();if(!step)throw new Error('script exhausted');return{choices:[{message:step}]}}}}};
  const ai=createAiAssistant({getCatalogue:async()=>CATALOGUE,env:{OPENAI_API_KEY:'test-key'},createClient:()=>client});
  const tc=(name,args)=>({role:'assistant',content:null,tool_calls:[{id:'c1',type:'function',function:{name,arguments:JSON.stringify(args)}}]});
  const mobileCatalogue=CATALOGUE.products.map(p=>({...p,cat:p.cat}));
  const history=[];const ask=async text=>{history.push({role:'user',content:L.cleanInput(text)});const out=await ai.handleChat({body:L.payloadFor(history),ip:'1.2.3.4'});return out};

  // 1. search -> cards
  script.push(tc('search_products',{keywords:['rice']}));
  const found=CATALOGUE.products.filter(p=>/rice/i.test(p.name)).slice(0,2);assert.ok(found.length>=1,'seed has rice');
  script.push({role:'assistant',content:'Here are two options.\n'+found.map(p=>`[[product:${p.id}]]`).join('\n')});
  let out=await ask('rice please');assert.equal(out.status,200);
  let r=L.readReply(out.body);history.push(r.entry);
  assert.deepEqual(r.products.map(p=>p.id),found.map(p=>p.id));
  for(const c of r.products){const real=CATALOGUE.products.find(p=>p.id===c.id);assert.equal(c.price,real.price,'price comes from the database');assert.equal(c.name,real.name);assert.equal(c.available,real.available!==false)}
  assert.doesNotMatch(r.text,/\[\[/,'tokens stripped by the server');

  // 2. follow-up: the history we send carries the product ids, so "the cheaper one" has context server-side
  script.push(say('Added later'));function say(t){return{role:'assistant',content:t}}
  out=await ask('which is cheaper?');assert.equal(out.status,200);
  const sentToModel=seen[seen.length-1].messages.map(m=>m.content).join('\n');
  assert.match(sentToModel,/Product cards shown to the customer/,'previous cards are remembered across turns');
  assert.ok(sentToModel.includes(`id ${found[0].id}`));

  // 3. confirmed add_to_cart -> cartActions -> real mobile basket line
  const target=found.find(p=>!(p.brands&&p.brands.length))||found[0];
  const brand=(target.brands&&target.brands[0])||'';
  history.push(L.readReply(out.body).entry);
  script.push(tc('add_to_cart',{product_id:target.id,quantity:2,customer_confirmed:true,brand}),say('Added 2.'));
  out=await ask('yes add two');assert.equal(out.status,200);
  r=L.readReply(out.body);assert.equal(r.actions.length,1);
  const added=L.addLineToCart([],mobileCatalogue,{productId:r.actions[0].productId,qty:r.actions[0].quantity,brand:r.actions[0].brand});
  assert.equal(added.ok,true);assert.equal(added.cart[0].qty,2);

  // 4. what the server rejects, the app never sends
  assert.equal((await ai.handleChat({body:{messages:[{role:'user',content:'x'.repeat(501)}]},ip:'x'})).status,400);
  assert.equal(L.payloadFor([{role:'user',content:L.cleanInput('x'.repeat(900))}]).messages[0].content.length,500);
  assert.equal(ai.isEnabled(),true);
});
test('contract: status and disabled responses the mobile app relies on',async()=>{
  const createAiAssistant=require(path.join(ROOT,'ai-assistant'));
  const off=createAiAssistant({getCatalogue:async()=>({products:[],categories:[]}),env:{}});
  assert.equal(off.isEnabled(),false);const out=await off.handleChat({body:{messages:[{role:'user',content:'hi'}]},ip:'x'});
  assert.equal(out.status,503);assert.equal(L.describeFailure(out.status,out.body).disabled,true);
});
