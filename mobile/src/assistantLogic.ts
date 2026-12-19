// Pure rules for the in-app Shopping Assistant. The assistant itself (OpenAI, prompts, product search,
// price and stock checks) lives on the existing server at POST /api/ai-assistant — the same endpoint the
// website uses. This file only holds what the *client* is responsible for, mirroring
// public/assets/ai-assistant.js: what to send, how to read the reply, and how to add to the basket.

export const MAX_HISTORY = 10;      // server keeps the last 10 turns
export const MAX_INPUT = 500;       // server rejects longer customer messages
export const MAX_QTY = 50;          // same limit as the website's basket
export const MAX_CARDS = 6;
export const REQUEST_TIMEOUT_MS = 45000;
export const WELCOME = 'Hello, I can help you find products, stay within a budget and add them to your basket. What are you shopping for?';
export const CHIPS = ["What's good for breakfast?", 'Snacks for a party of 10', 'Something under £10', 'I need a cheaper alternative'];

export type Card = { id: number; name: string; category: string; price: number; oldPrice: number | null; image: string; tag: string; available: boolean; description: string; brands: string[] };
export type CartAction = { productId: number; name: string; quantity: number; brand: string };
export type HistoryEntry = { role: 'user' | 'assistant'; content: string; productIds?: number[] };
export type CartLine = { productId: number | string; qty: number; brand?: string; replacement?: string; note?: string; variationId?: number | string | null; size?: string };

export const cleanInput = (text: string): string => String(text || '').trim().slice(0, MAX_INPUT);
export const payloadFor = (history: HistoryEntry[]) => ({ messages: history.slice(-MAX_HISTORY) });
export const money = (n: number): string => `£${Number(n).toFixed(2)}`;

const isCard = (p: any): p is Card => !!p && Number.isInteger(p.id) && p.id > 0 && typeof p.name === 'string' && typeof p.price === 'number' && Number.isFinite(p.price);

// Reads a successful reply. Cards come only from records the server built from its catalogue; anything
// malformed is dropped rather than shown.
export function readReply(body: any): { text: string; products: Card[]; actions: CartAction[]; entry: HistoryEntry } {
  const products: Card[] = (Array.isArray(body && body.products) ? body.products : []).filter(isCard).slice(0, MAX_CARDS).map((p: any) => ({
    id: p.id, name: p.name, category: String(p.category || ''), price: p.price, oldPrice: typeof p.oldPrice === 'number' ? p.oldPrice : null,
    image: String(p.image || ''), tag: String(p.tag || ''), available: p.available !== false, description: String(p.description || ''),
    brands: Array.isArray(p.brands) ? p.brands.map(String).filter(Boolean) : []
  }));
  const actions: CartAction[] = (Array.isArray(body && body.cartActions) ? body.cartActions : [])
    .filter((a: any) => a && Number.isInteger(a.productId) && Number.isInteger(a.quantity))
    .map((a: any) => ({ productId: a.productId, name: String(a.name || 'item'), quantity: a.quantity, brand: String(a.brand || '') }));
  const text = String((body && body.reply) || '').slice(0, 1400);
  return { text, products, actions, entry: { role: 'assistant', content: text, productIds: products.map(p => p.id).slice(0, MAX_CARDS) } };
}

// Short note appended to the history when the basket refused an add, so the model knows (same as the website).
export const failureNote = (name: string, error: string): string => `[The storefront could not add ${name}: ${error}]`.slice(0, 180);

// Adds to the app's existing basket (the same { productId, qty, brand } lines the Product screen creates),
// applying the same checks as the website's basket. The price is never taken from the assistant: the app
// prices every line from its own catalogue.
export function addLineToCart(
  cart: CartLine[],
  products: any[],
  { productId, qty, brand }: { productId: number | string; qty: number; brand?: string }
): { ok: true; cart: CartLine[]; name: string; qty: number; brand: string } | { ok: false; error: string } {
  const p = products.find(x => String(x.id) === String(productId));
  if (!p) return { ok: false, error: 'That product is no longer available. Please refresh the catalogue.' };
  if (p.customQuantity?.enabled === true) return { ok: false, error: `Please open ${p.name} and select a custom quantity before adding it to your basket.` };
  if (p.available === false) return { ok: false, error: `${p.name} is sold out. Please choose another product.` };
  if (Array.isArray(p.variations) && p.variations.length) return { ok: false, error: `Please choose a size for ${p.name} before adding it to your basket.` };
  const q = Number(qty);
  if (!Number.isInteger(q) || q < 1 || q > MAX_QTY) return { ok: false, error: `Please choose a quantity from 1 to ${MAX_QTY}.` };
  const brands: string[] = Array.isArray(p.brands) ? p.brands.map((b: any) => String(b).trim()).filter(Boolean) : [];
  let chosen = typeof brand === 'string' ? brand.trim() : '';
  if (brands.length) {
    if (!chosen) return { ok: false, error: 'Please select a brand.' };
    const match = brands.find(b => b === chosen) || brands.find(b => b.toLowerCase() === chosen.toLowerCase());
    if (!match) return { ok: false, error: 'Please select a valid brand.' };
    chosen = match;
  } else chosen = '';
  const i = cart.findIndex(l => String(l.productId) === String(p.id) && (l.brand || '') === chosen && !l.replacement && !l.note);
  const next = i >= 0 ? cart.map((l, j) => (j === i ? { ...l, qty: l.qty + q } : l)) : [...cart, { productId: p.id, qty: q, brand: chosen, replacement: '' }];
  return { ok: true, cart: next, name: p.name, qty: q, brand: chosen };
}

// What to tell the customer when a request fails, and whether "Try again" makes sense.
export function describeFailure(status: number | undefined, body: any, kind?: string): { message: string; canRetry: boolean; disabled?: boolean } {
  if (kind === 'timeout') return { message: 'That took too long. Please try again.', canRetry: true };
  if (kind === 'offline') return { message: "We couldn't reach the shop just now. Check your connection and try again.", canRetry: true };
  if (kind === 'config') return { message: 'The app is not connected to the shop yet.', canRetry: false };
  const message = (body && typeof body.error === 'string' && body.error) || 'Something went wrong. Please try again.';
  if (status === 400) return { message, canRetry: false };                 // a bad request won't succeed if repeated
  if (body && body.code === 'disabled') return { message, canRetry: false, disabled: true };
  return { message, canRetry: true };
}
