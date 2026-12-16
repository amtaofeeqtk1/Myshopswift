const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const ts=require('typescript');
const Module=require('node:module');

const file=path.resolve(__dirname,'../src/whatsapp.ts');
const mod=new Module(file,module);mod.filename=file;mod.paths=module.paths;
mod._compile(ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText,file);
const {SHOPPING_SUPPORT_MESSAGE,whatsappSupportLinks}=mod.exports;

test('WhatsApp support links use the configured international MyShopSwift number and requested message',()=>{
  const config=JSON.parse(fs.readFileSync(path.resolve(__dirname,'../app.json'),'utf8'));
  const links=whatsappSupportLinks(config.expo.extra.whatsappSupportNumber);
  assert.equal(config.expo.extra.whatsappSupportNumber,'447739320205');
  assert.equal(links.app,'https://wa.me/447739320205?text='+encodeURIComponent('Hello MyShopSwift, I need assistance with my shopping.'));
  assert.equal(decodeURIComponent(new URL(links.web).searchParams.get('text')),SHOPPING_SUPPORT_MESSAGE);
  assert.equal(new URL(links.web).searchParams.get('phone'),'447739320205');
});

test('WhatsApp link builder accepts formatted input and rejects invalid numbers',()=>{
  assert.equal(whatsappSupportLinks('+44 7739 320205').app,whatsappSupportLinks('447739320205').app);
  assert.equal(whatsappSupportLinks(''),null);
  assert.equal(whatsappSupportLinks('support line'),null);
});
