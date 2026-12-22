'use strict';
// Runs the REAL App.tsx without a device: a tiny hook runtime (via React's dispatcher),
// string stand-ins for React Native components, and stubs for the native modules.
// It proves the app's navigation LOGIC end to end (taps, state, history, header, hardware
// Back). It cannot prove native rendering, touch feedback or animation — those need a
// device/emulator.
const Module = require('node:module');
const path = require('node:path');
const fs = require('node:fs');
const ts = require('typescript');
const React = require('react');
const INTERNALS = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
const ROOT = path.resolve(__dirname, '../..');
// The app polls with setInterval; don't let those timers keep the test process alive.
// Controllable clock: each simulated user action happens 1s after the previous one, so the app's
// double-tap guards behave as they would for a real person. Tests that want a rapid double tap
// call the handlers directly with no time passing.
const clock = { t: 1_700_000_000_000 };
Date.now = () => clock.t;
const realSetInterval = global.setInterval;
global.setInterval = (fn, ms, ...a) => { const t = realSetInterval(fn, ms, ...a); if (t && t.unref) t.unref(); return t; };

for (const ext of ['.ts', '.tsx']) Module._extensions[ext] = (m, filename) => {
  const out = ts.transpileModule(fs.readFileSync(filename, 'utf8'), { fileName: filename, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
  m._compile(out, filename);
};

for (const ext of ['.jpg', '.png']) Module._extensions[ext] = m => { m.exports = 'asset'; };

const PRODUCTS = [
  { id: 1, name: 'Local Rice, 5kg', cat: 'Grains', price: 12.5, description: 'Rice', brands: [], available: true },
  { id: 2, name: 'Basmati Rice, 2kg', cat: 'Grains', price: 6.5, description: 'Basmati', brands: [], available: true },
  { id: 3, name: 'Millet, 1kg', cat: 'Grains', price: 3.2, description: 'Millet', brands: [], available: true },
  { id: 4, name: 'Power Bank', cat: 'Gadgets', price: 17.99, description: 'PB', brands: [], available: true },
  { id: 5, name: 'Earbuds', cat: 'Gadgets', price: 14.99, description: 'EB', brands: [], available: true },
  { id: 6, name: 'Palm Oil, 1L', cat: 'Oils', price: 6.2, description: 'Oil', brands: [], available: true }
];
const CATEGORIES = [{ id: 1, name: 'Grains', image: '' }, { id: 2, name: 'Gadgets', image: '' }, { id: 3, name: 'Oils', image: '' }];

function createEnv({ user = false, products = PRODUCTS, storage = new Map() } = {}) {
  const env = { calls: [], toasts: [], alerts: [], hardwareHandlers: [], linkHandlers: [], dirty: false, catalogueRequest: null, storage, orderPayload: null };

  // ---------- stubs ----------
  const host = name => name;
  const RN = {
    View: host('View'), Text: host('Text'), Image: host('Image'), ScrollView: host('ScrollView'), FlatList: host('FlatList'), TextInput: host('TextInput'),
    TouchableOpacity: host('TouchableOpacity'), Pressable: host('Pressable'), ActivityIndicator: host('ActivityIndicator'), SafeAreaView: host('SafeAreaView'),
    StyleSheet: { create: x => x }, StatusBar: { currentHeight: 24 }, Platform: { OS: 'android' },
    Alert: { alert: (...a) => env.alerts.push(a) },
    AppState: { addEventListener: () => ({ remove() {} }) },
    BackHandler: { addEventListener: (n, cb) => { env.hardwareHandlers.push(cb); return { remove() { env.hardwareHandlers = env.hardwareHandlers.filter(h => h !== cb); } }; } },
    ToastAndroid: { show: m => env.toasts.push(m), SHORT: 0 },
    Keyboard: { addListener: () => ({ remove() {} }) },
    Animated: { Value: class { constructor(v) { this.v = v; } interpolate() { return 0; } }, View: 'Animated.View', timing: () => ({ start() {} }), loop: () => ({ start() {}, stop() {} }) }
  };
  const fixtures = path => {
    if (path === '/api/products') return { products, categories: CATEGORIES };
    if (path === '/api/fast-picks') return { picks: [{ productId: 1, name: 'Local Rice, 5kg', price: 12.5, category: 'Grains', image: '', available: true }] };
    if (path === '/api/auth/me') return { user: user ? { id: 'u1', name: 'Ada', email: 'a@b.c', emailVerified: true } : null };
    if (path === '/api/orders/mine') return { orders: [] };
    if (path === '/api/rewards/me') return { balance: 10, transactions: [], howToEarn: { voucherPointsPerPound: 10 } };
    if (path.startsWith('/api/checkout/delivery-estimate')) return { available: true, deliveryFee: 3, zone: { name: 'East London' }, deliveryFreeReason: null };
    if (path === '/api/auth/logout') return {};
    if (path.includes('/cancel-card-checkout')) return {};
    throw new Error('stub: no fixture for ' + path);
  };
  // Scriptable assistant backend: env.ai.queue holds the next responses ({status,body} | {fail:'offline'|'timeout'} | function -> either).
  env.ai = { enabled: true, queue: [], requests: [], statusFails: false };
  const apiRaw = async (p, opts = {}) => {
    env.calls.push(p);
    if (p === '/api/ai-assistant/status') { if (env.ai.statusFails) throw Object.assign(new Error('offline'), { kind: 'offline' }); return { ok: true, status: 200, body: { enabled: env.ai.enabled }, retryAfter: null }; }
    if (p === '/api/ai-assistant') {
      const req = JSON.parse(opts.body); env.ai.requests.push(req);
      let next = env.ai.queue.shift(); if (typeof next === 'function') next = await next(req);
      if (!next) throw new Error('assistant stub: no response queued');
      if (next.fail) throw Object.assign(new Error(next.fail), { kind: next.fail });
      return { ok: next.status >= 200 && next.status < 300, status: next.status, body: next.body, retryAfter: null };
    }
    throw new Error('stub: no apiRaw fixture for ' + p);
  };
  const apiStub = { apiRaw, api: async (p,opts={}) => { env.calls.push(p); if (p === '/api/products' && env.catalogueRequest) return env.catalogueRequest(); if(p.startsWith('/api/checkout/delivery-estimate')&&env.deliveryRequest)return env.deliveryRequest(p); if(p==='/api/orders'){env.orderPayload=JSON.parse(opts.body||'{}');return {order:{id:'order-123'}}} return fixtures(p); }, imageUrl: p => p || '', saveSession: async () => {}, clearSession: async () => {} };
    const stubs = {
    'react-native': RN,
    'react-native-safe-area-context': {
      SafeAreaProvider: host('SafeAreaProvider'),
      SafeAreaView: host('SafeAreaView')
    },
    'expo-linking': { getInitialURL: async () => null, addEventListener: (n, cb) => { env.linkHandlers.push(cb); return { remove() {} }; } },
    'expo-web-browser': { openAuthSessionAsync: async () => ({ type: 'cancel' }) },
    'expo-constants': { __esModule: true, default: { expoConfig: { extra: { whatsappSupportNumber: '447739320205' } } } },
    'expo-secure-store': {getItemAsync:async key=>env.storage.has(key)?env.storage.get(key):null,setItemAsync:async(key,value)=>{env.storage.set(key,value)},deleteItemAsync:async key=>{env.storage.delete(key)}},
    '@expo/vector-icons': { Ionicons: 'Ionicons' }
  };

  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (stubs[request]) return stubs[request];
    if (/\.(jpg|png)$/.test(request)) return 'asset';
    if (request === './api' || request === './src/api') return apiStub;
    if (parent && parent.filename === path.join(ROOT, 'App.tsx')) {
      if (request === './src/ClubcardScreen') return { __esModule: true, default: 'ClubcardScreen' };
      if (request === './src/WhatsAppSupportButton') return { __esModule: true, default: () => React.createElement('TouchableOpacity', { accessibilityRole: 'button', accessibilityLabel: 'Need help? Contact MyShopSwift on WhatsApp' }, React.createElement('Text', null, 'Need help?')) };
    }
    return origLoad.apply(this, arguments);
  };
  for (const k of Object.keys(require.cache)) if (k.startsWith(ROOT) && !k.includes('node_modules') && !k.includes('/tests/')) delete require.cache[k];
  const App = require(path.join(ROOT, 'App.tsx')).default;
  Module._load = origLoad;

  // ---------- hook runtime ----------
  const cells = []; let idx = 0, pending = [], tree = null;
  const same = (a, b) => a && b && a.length === b.length && a.every((d, i) => Object.is(d, b[i]));
  const dispatcher = {
    useState(init) { const i = idx++; if (!(i in cells)) cells[i] = { v: typeof init === 'function' ? init() : init }; const c = cells[i]; return [c.v, u => { const nv = typeof u === 'function' ? u(c.v) : u; if (!Object.is(nv, c.v)) { c.v = nv; env.dirty = true; } }]; },
    useRef(init) { const i = idx++; if (!(i in cells)) cells[i] = { current: init }; return cells[i]; },
    useMemo(fn, deps) { const i = idx++; const c = cells[i]; if (c && same(deps, c.deps)) return c.v; const v = fn(); cells[i] = { v, deps }; return v; },
    useCallback(fn, deps) { return dispatcher.useMemo(() => fn, deps); },
    useEffect(fn, deps) { const i = idx++; if (!(i in cells)) cells[i] = { deps: undefined, cleanup: null, fresh: true }; const c = cells[i]; if (!c.fresh && deps && same(deps, c.deps)) return; c.fresh = false; pending.push(() => { if (typeof c.cleanup === 'function') c.cleanup(); c.deps = deps; c.cleanup = fn(); }); },
    useContext() { return null; }
  };
  dispatcher.useLayoutEffect = dispatcher.useEffect;
  const stateless = { ...dispatcher, useState: v => [typeof v === 'function' ? v() : v, () => {}], useRef: v => ({ current: v }), useMemo: f => f(), useEffect() {}, useLayoutEffect() {} };

  function expand(node) {
    if (node === null || node === undefined || typeof node === 'boolean') return [];
    if (Array.isArray(node)) return node.flatMap(expand);
    if (typeof node === 'string' || typeof node === 'number') return [{ text: String(node) }];
    const { type, props } = node;
    if (typeof type === 'function') { const prev = INTERNALS.H; INTERNALS.H = stateless; try { return expand(type(props)); } finally { INTERNALS.H = prev; } }
    if (type && type.$$typeof === Symbol.for('react.memo')) return expand({ ...node, type: type.type });
    if (type === React.Fragment || typeof type === 'object') return expand(props.children);
    let kids;
    if (type === 'FlatList') {
      kids = [...expand(props.ListHeaderComponent), ...(props.data.length ? props.data.flatMap((item, index) => expand(props.renderItem({ item, index }))) : expand(props.ListEmptyComponent)), ...expand(props.ListFooterComponent)];
    } else kids = expand(props.children);
    return [{ type, props, children: kids }];
  }
  env.render = () => {
    let guard = 0;
    do {
      env.dirty = false; idx = 0; pending = [];
      INTERNALS.H = dispatcher; let out;
      try { out = App(); } finally { INTERNALS.H = null; }
      tree = { children: expand(out) };
      const run = pending; pending = []; run.forEach(f => f());
      if (++guard > 40) throw new Error('render loop');
    } while (env.dirty);
    return tree;
  };
  env.settle = async () => { for (let i = 0; i < 6; i++) { await new Promise(r => setImmediate(r)); if (env.dirty) env.render(); } return tree; };
  env.start = async () => { env.render(); await env.settle(); return env; };

  // ---------- queries & actions ----------
  const walk = (n, f) => { if (!n) return; f(n); (n.children || []).forEach(c => walk(c, f)); };
  const textOf = n => (n.text !== undefined ? n.text : (n.children || []).map(textOf).join(''));
  env.findAll = pred => { const out = []; walk(tree, n => { if (n.type && pred(n)) out.push(n); }); return out; };
  env.find = pred => env.findAll(pred)[0] || null;
  env.byLabel = label => env.findAll(n => n.props.accessibilityLabel === label);
  env.text = n => textOf(n);
  env.byText = (txt, type) => env.findAll(n => (!type || n.type === type) && textOf(n).trim() === txt);
  env.hasText = txt => { let hit = false; walk(tree, n => { if (n.text !== undefined && n.text.includes(txt)) hit = true; }); return hit; };
  env.backButtons = () => env.byLabel('Go back');
  env.press = async n => { if (!n) throw new Error('nothing to press'); clock.t += 1000; n.props.onPress(); env.render(); await env.settle(); };
  env.pressText = async (txt, type = 'TouchableOpacity') => { const n = env.byText(txt, type)[0]; if (!n) throw new Error(`no ${type} with text "${txt}"`); await env.press(n); };
  env.tab = async name => { const n = env.findAll(n => n.type === 'TouchableOpacity' && n.props.accessibilityRole === 'button' && textOf(n).endsWith(name) && n.props.style && n.props.style.alignItems !== undefined); await env.press(n[n.length - 1]); };
  env.pressBack = async () => { await env.press(env.backButtons()[0]); };
  env.advance = ms => { clock.t += ms; };
  env.hardwareBack = async () => { clock.t += 1000; const r = env.hardwareHandlers[env.hardwareHandlers.length - 1](); env.render(); await env.settle(); return r; };
  env.type = async (placeholder, value) => { const n = env.find(n => n.type === 'TextInput' && n.props.placeholder === placeholder); n.props.onChangeText(value); env.render(); await env.settle(); };
  env.inputValue = placeholder => env.find(n => n.type === 'TextInput' && n.props.placeholder === placeholder).props.value;
  // The visible screen is identified by its distinctive heading/body text.
  env.screen = () => {
    const marks = [['Swift Assistant', 'Assistant'], ['Shop the catalogue', 'Shop'], ['Delivery & payment', 'Checkout'], ['Your basket', 'Basket'], ['Your orders', 'Orders'], ['Swift Rewards', 'Rewards'], ['Add to basket', 'Product'], ['Update basket item', 'Product'], ['Your account', 'Account'], ['YOUR FAVOURITE NEIGHBOURHOOD MARKET', 'Home']];
    for (const [t, name] of marks) if (env.hasText(t)) return name;
    if (env.find(n => n.type === 'ClubcardScreen')) return 'Clubcard';
    if (env.hasText('Forgot password?') || env.hasText('Sign in')) return 'Account';
    return 'Unknown';
  };
  env.headerTitle = () => { const n = env.find(n => n.props.accessibilityRole === 'header'); return n ? textOf(n) : null; };
  return env;
}
module.exports = { createEnv, PRODUCTS, CATEGORIES };
