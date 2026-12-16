const {test}=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs');const path=require('node:path');const Module=require('node:module');const ts=require('typescript');
function loadTs(rel){const p=path.resolve(__dirname,rel);const m=new Module(p,module);m.filename=p;m.paths=module.paths;m._compile(ts.transpileModule(fs.readFileSync(p,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2019}}).outputText,p);return m.exports}
const mobileQr=loadTs('../src/qr.ts'),webQr=require('../../public/assets/qr.js');
test('mobile QR encoder produces exactly the same matrix as the website encoder',()=>{
  const samples=['MSW1.AbCdEfGhIjKlMnOpQrStUvWxYz012345','MSW1.'+'Zq3-_9'.repeat(5)+'ab','A','x'.repeat(120),'é€ unicode ✓'];
  for(const t of samples)for(const ecc of ['L','M','Q','H']){let a,b;try{a=webQr.encode(t,{ecc})}catch(e){assert.throws(()=>mobileQr.encode(t,{ecc}));continue}b=mobileQr.encode(t,{ecc});
    assert.deepEqual(b.modules,a.modules,`${ecc} ${t.slice(0,12)}`);assert.equal(b.version,a.version);assert.equal(b.mask,a.mask)}
});
test('Clubcard screen reads the shared backend and never invents card data',()=>{
  const screen=fs.readFileSync(path.resolve(__dirname,'../src/ClubcardScreen.tsx'),'utf8'),app=fs.readFileSync(path.resolve(__dirname,'../App.tsx'),'utf8');
  assert.match(screen,/api\('\/api\/clubcard\/me'\)/);assert.match(screen,/api\('\/api\/rewards\/redeem'/);
  assert.doesNotMatch(screen,/Math\.random|MSW\d{6}|AsyncStorage/,'no local card generation or storage');
  assert.match(app,/screen==='Clubcard'\)body=<ClubcardScreen/);assert.match(app,/btn\('Clubcard',\(\)=>go\('Clubcard'\)/);
  assert.match(app,/api\(mode==='Register'\?'\/api\/auth\/register':'\/api\/auth\/login'/,'mobile registers through the same endpoint that creates the card');
});

test('Home screen shows the shared Fast Picks feed (no hard-coded ids), refreshes on a timer and when the app returns to the foreground',()=>{
  const app=fs.readFileSync(path.resolve(__dirname,'../App.tsx'),'utf8');
  assert.doesNotMatch(app,/\[1,27,8,17,28,13,9,32\]/);
  assert.match(app,/api\('\/api\/fast-picks',\{cache:'no-store'\}\)/);assert.match(app,/TODAY’S FAST PICKS/);
  assert.match(app,/setInterval\(\(\)=>\{loadPicks\(\);loadFlyers\(\)\},60000\)/);assert.match(app,/AppState\.addEventListener\('change'/);
  assert.match(app,/fastPicks\.length>0&&/,'section hidden when nothing is live');
  assert.match(app,/available:k\.available/,'availability comes from the server');
});
