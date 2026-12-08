// Drives the real App.tsx + AssistantScreen against a scripted copy of the existing /api/ai-assistant backend.
const {test}=require('node:test');const assert=require('node:assert/strict');
const {createEnv}=require('./helpers/app-harness');
const POWER={id:4,name:'Power Bank',category:'Gadgets',price:17.99,oldPrice:21.99,image:'',tag:'',available:true,description:'',brands:[]};
const reply=(text,products=[],cartActions=[])=>({status:200,body:{reply:text,products,cartActions}});
const PH='Ask for a product, budget or brand';
const start=async(o,pre)=>{const e=createEnv(o);if(pre)pre(e);return e.start()};
const openAssistant=async e=>e.press(e.byLabel('Open shopping assistant')[0]);
const say=async(e,t)=>{await e.type(PH,t);await e.press(e.byLabel('Send message')[0])};
const texts=e=>e.findAll(n=>n.type==='Text').map(n=>e.text(n));
const cartText=e=>e.text(e.byLabel('Basket')[0]);

test('entry points: Home banner and Shop button show; they disappear if the server says the assistant is off; stay if status is unreachable',async()=>{
  const on=await start();assert.equal(on.byLabel('Open shopping assistant').length,1);await on.tab('Shop');assert.equal(on.byLabel('Open shopping assistant').length,1,'Shop button');
  const off=await start({},e=>{e.ai.enabled=false});assert.equal(off.byLabel('Open shopping assistant').length,0);await off.tab('Shop');assert.equal(off.byLabel('Open shopping assistant').length,0);
  const unknown=await start({},e=>{e.ai.statusFails=true});assert.equal(unknown.byLabel('Open shopping assistant').length,1,'offline status check does not hide it');
});
test('opening the assistant: own screen, back button, welcome message, suggestions, no tab bar in the way',async()=>{
  const e=await start();await openAssistant(e);
  assert.equal(e.screen(),'Assistant');assert.equal(e.headerTitle(),'Shopping assistant');assert.equal(e.backButtons().length,1);
  assert.ok(e.hasText('Hello, I can help you find products'));assert.ok(e.hasText('Snacks for a party of 10'));
  assert.equal(e.byText('Orders','TouchableOpacity').length,0,'tab bar hidden so it cannot cover the input');
  assert.equal(e.byLabel('Message').length,1);
});
test('normal question: sends exactly the website contract, shows typing, blocks double sends, then shows reply and real cards',async()=>{
  const e=await start();await openAssistant(e);let release;
  e.ai.queue.push(()=>new Promise(r=>{release=()=>r(reply('Here is one option.',[POWER]))}));
  await e.type(PH,'  Do you have a power bank?  ');
  const send=e.byLabel('Send message')[0];send.props.onPress();send.props.onPress();e.render();await e.settle();   // rapid double tap
  assert.equal(e.ai.requests.length,1,'one request only');
  assert.deepEqual(e.ai.requests[0],{messages:[{role:'user',content:'Do you have a power bank?'}]});
  assert.equal(texts(e).filter(t=>t==='Do you have a power bank?').length,1,'one customer bubble');
  assert.equal(e.byLabel('Assistant is typing').length,1,'typing indicator while waiting');
  assert.equal(e.byLabel('Send message')[0].props.disabled,true,'send disabled while waiting');
  assert.equal(e.inputValue(PH),'','input cleared');assert.equal(e.hasText('Snacks for a party of 10'),false,'suggestions go once chatting');
  release();await e.settle();
  assert.equal(e.byLabel('Assistant is typing').length,0);assert.ok(e.hasText('Here is one option.'));
  assert.equal(e.byLabel('View Power Bank').length,1);assert.ok(e.hasText('£17.99'));assert.ok(e.hasText('£21.99'),'previous price shown');assert.ok(e.hasText('In stock'));assert.ok(e.hasText('Gadgets'));
});
test('follow-up questions send the earlier turns, including which products were shown',async()=>{
  const e=await start();await openAssistant(e);
  e.ai.queue.push(reply('Try this.',[POWER]),reply('Anything cheaper is the earbuds.'));
  await say(e,'power bank?');await say(e,'something cheaper');
  assert.deepEqual(e.ai.requests[1].messages,[{role:'user',content:'power bank?'},{role:'assistant',content:'Try this.',productIds:[4]},{role:'user',content:'something cheaper'}]);
});
test('tapping a recommended product opens the existing product screen; Back returns to the same conversation without re-asking',async()=>{
  const e=await start();await openAssistant(e);e.ai.queue.push(reply('Try this.',[POWER]));await say(e,'power bank?');
  await e.press(e.byLabel('View Power Bank')[0]);
  assert.equal(e.screen(),'Product');assert.ok(e.hasText('Power Bank'));assert.equal(e.headerTitle(),'Product detail');
  await e.pressBack();
  assert.equal(e.screen(),'Assistant');assert.ok(e.hasText('Try this.'));assert.equal(e.byLabel('View Power Bank').length,1);assert.equal(e.ai.requests.length,1,'no new request');
  assert.equal(await e.hardwareBack(),true);assert.equal(e.screen(),'Home');
  await openAssistant(e);assert.ok(e.hasText('Try this.'),'conversation survives closing and reopening');
});
test('Add to basket on a card uses the existing basket (merging repeats); sold-out and brand-less choices are refused',async()=>{
  const e=await start();await openAssistant(e);
  e.ai.queue.push(reply('Options.',[POWER,{...POWER,id:5,name:'Earbuds',available:false},{...POWER,id:6,name:'Palm Oil, 1L',brands:['Kings']}]));await say(e,'stuff');
  const add=n=>e.byLabel(`Add ${n} to basket`)[0];
  assert.equal(add('Earbuds').props.disabled,true,'sold out cannot be added');assert.ok(e.hasText('Out of stock'));
  add('Power Bank').props.onPress();e.render();assert.match(cartText(e),/1/);
  add('Power Bank').props.onPress();e.render();assert.match(cartText(e),/2/);
  add('Palm Oil, 1L').props.onPress();e.render();assert.match(cartText(e),/2/,'brand-required product not added without a brand');
  await e.press(e.byLabel('Basket')[0]);assert.equal(e.screen(),'Basket');assert.ok(e.hasText('Power Bank'));
});
test('server cart actions are applied to the basket with a notice and a View basket link; failures are explained and reported back',async()=>{
  const e=await start();await openAssistant(e);
  e.ai.queue.push(reply('Done.',[],[{productId:4,name:'Power Bank',quantity:2,brand:''},{productId:999,name:'Ghost',quantity:1,brand:''}]),reply('ok'));
  await say(e,'yes add two');
  assert.ok(e.hasText('Added 2 × Power Bank to your basket.'));assert.match(cartText(e),/2/);
  assert.ok(e.hasText("I couldn't add Ghost to your basket. That product is no longer available."));
  await say(e,'thanks');
  assert.match(e.ai.requests[1].messages[1].content,/Done\. \[The storefront could not add Ghost: That product is no longer available/,'the model is told the add failed');
  await e.pressText('View basket');assert.equal(e.screen(),'Basket');
});
test('errors: offline -> Try again resends the same message once; success clears the error',async()=>{
  const e=await start();await openAssistant(e);
  e.ai.queue.push({fail:'offline'});await say(e,'rice');
  assert.ok(e.hasText("We couldn't reach the shop just now. Check your connection and try again."));assert.equal(e.byLabel('Try again').length,1);assert.equal(e.byLabel('Send message')[0].props.disabled,true,'empty draft');
  e.ai.queue.push(reply('Found rice.'));await e.press(e.byLabel('Try again')[0]);
  assert.equal(e.ai.requests.length,2);assert.deepEqual(e.ai.requests[1],e.ai.requests[0],'same payload, message not duplicated');
  assert.ok(e.hasText('Found rice.'));assert.equal(e.byLabel('Try again').length,0);assert.equal(texts(e).filter(t=>t==='rice').length,1);
});
test('errors: timeout, busy/rate-limit and bad requests behave sensibly; the app never crashes',async()=>{
  const e=await start();await openAssistant(e);
  e.ai.queue.push({fail:'timeout'});await say(e,'a');assert.ok(e.hasText('That took too long. Please try again.'));assert.equal(e.byLabel('Try again').length,1);
  e.ai.queue.push({status:429,body:{error:"You've sent a lot of messages. Please wait a few minutes and try again.",code:'rate_limited'}});await e.press(e.byLabel('Try again')[0]);
  assert.ok(e.hasText("You've sent a lot of messages."));assert.equal(e.byLabel('Try again').length,1);
  e.ai.queue.push({status:502,body:{}});await e.press(e.byLabel('Try again')[0]);assert.ok(e.hasText('Something went wrong. Please try again.'));
  e.ai.queue.push({status:400,body:{error:'Please keep your message under 500 characters.'}});await e.press(e.byLabel('Try again')[0]);
  assert.ok(e.hasText('Please keep your message under 500 characters.'));assert.equal(e.byLabel('Try again').length,0,'no retry for a request that cannot succeed');
  e.ai.queue.push({status:200,body:null});await say(e,'b');assert.equal(e.screen(),'Assistant','malformed success body handled');
});
test('assistant switched off on the server: explained once, entry points then disappear',async()=>{
  const e=await start();await openAssistant(e);
  e.ai.queue.push({status:503,body:{error:'The shopping assistant is not available right now.',code:'disabled'}});await say(e,'hi');
  assert.ok(e.hasText('The shopping assistant is not available right now.'));assert.equal(e.byLabel('Try again').length,0);
  await e.pressBack();assert.equal(e.byLabel('Open shopping assistant').length,0);
});
test('New chat clears the conversation and the history sent next; a reply still in flight is ignored',async()=>{
  const e=await start();await openAssistant(e);let release;
  e.ai.queue.push(()=>new Promise(r=>{release=()=>r(reply('LATE REPLY',[POWER]))}));await say(e,'first');
  await e.press(e.byLabel('Start a new chat')[0]);
  assert.equal(e.hasText('first'),false);assert.equal(e.byLabel('Assistant is typing').length,0);
  release();await e.settle();assert.equal(e.hasText('LATE REPLY'),false,'stale answer discarded');assert.equal(e.byLabel('View Power Bank').length,0);
  e.ai.queue.push(reply('Fresh.'));await say(e,'second');assert.deepEqual(e.ai.requests[1],{messages:[{role:'user',content:'second'}]},'old turns not carried over');assert.ok(e.hasText('Fresh.'));
});
test('signing out clears the conversation so the next customer on the device never sees it',async()=>{
  const e=await start({user:true});await openAssistant(e);e.ai.queue.push(reply('Private answer.'));await say(e,'my private question');
  await e.pressBack();await e.tab('Account');await e.pressText('Sign out');assert.equal(e.screen(),'Home');
  await openAssistant(e);assert.equal(e.hasText('my private question'),false);assert.equal(e.hasText('Private answer.'),false);assert.ok(e.hasText('Hello, I can help you find products'));
});
test('long input is capped at the server limit; empty input cannot be sent',async()=>{
  const e=await start();await openAssistant(e);
  assert.equal(e.byLabel('Send message')[0].props.disabled,true);assert.equal(e.find(n=>n.props.accessibilityLabel==='Message').props.maxLength,500);
  e.ai.queue.push(reply('ok'));await say(e,'x'.repeat(800));assert.equal(e.ai.requests[0].messages[0].content.length,500);
  await e.type(PH,'   ');assert.equal(e.byLabel('Send message')[0].props.disabled,true);
});
test('no duplicate headers or back buttons on the assistant screen; back button returns to where the customer came from',async()=>{
  const e=await start();await e.tab('Shop');await openAssistant(e);
  assert.equal(e.backButtons().length,1);assert.equal(e.findAll(n=>n.props.accessibilityRole==='header').length,1);
  await e.pressBack();assert.equal(e.screen(),'Shop');
});
