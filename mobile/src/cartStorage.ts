import * as SecureStore from 'expo-secure-store';

export type CartStorageAdapter = Pick<typeof SecureStore, 'getItemAsync' | 'setItemAsync' | 'deleteItemAsync'>;
export type PersistedCartLine = { productId: number | string; qty: number | string; purchaseMode?: 'custom_quantity'; customUnit?: string; variationId?: number | string | null; size?: string; brand?: string; replacement?: string; note?: string; lineId?: string };

const PREFIX = 'myshopswift-cart-v1';
const ACTIVE_KEY = `${PREFIX}-active`;
const CHUNK_LENGTH = 1400;
let generationCounter = 0;
let writeQueue: Promise<void> = Promise.resolve();

function utf8Chunks(value: string): string[] {
  const chunks: string[] = [];
  let chunk = '', bytes = 0;
  for (const character of value) {
    const point = character.codePointAt(0) || 0;
    const size = point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
    if (bytes + size > CHUNK_LENGTH) { chunks.push(chunk); chunk = ''; bytes = 0; }
    chunk += character;
    bytes += size;
  }
  if (chunk || !chunks.length) chunks.push(chunk);
  return chunks;
}

function normalizeCart(value: unknown): PersistedCartLine[] {
  if (!Array.isArray(value)) return [];
  return value.filter((line: any) => {
    if (!line || (typeof line.productId !== 'number' && typeof line.productId !== 'string')) return false;
    if (line.purchaseMode === 'custom_quantity') return typeof line.qty === 'string' || typeof line.qty === 'number';
    return Number.isSafeInteger(Number(line.qty)) && Number(line.qty) > 0;
  }).map((line: any) => ({
    productId: line.productId,
    qty: line.qty,
    ...(line.purchaseMode === 'custom_quantity' ? { purchaseMode: 'custom_quantity' as const, customUnit: String(line.customUnit || '') } : {}),
    ...(line.variationId !== undefined && line.variationId !== null ? { variationId: line.variationId } : {}),
    ...(line.size ? { size: String(line.size) } : {}),
    ...(line.brand ? { brand: String(line.brand) } : {}),
    ...(line.replacement ? { replacement: String(line.replacement) } : {}),
    ...(line.note ? { note: String(line.note) } : {}),
    ...(line.lineId ? { lineId: String(line.lineId) } : {})
  }));
}

async function readManifest(storage: CartStorageAdapter) {
  const raw = await storage.getItemAsync(ACTIVE_KEY);
  if (!raw) return null;
  try {
    const manifest = JSON.parse(raw);
    if (typeof manifest.id !== 'string' || !Number.isInteger(manifest.count) || manifest.count < 0 || manifest.count > 1000) return null;
    return manifest as { id: string; count: number };
  } catch { return null; }
}

export async function loadCart(storage: CartStorageAdapter = SecureStore): Promise<PersistedCartLine[]> {
  const manifest = await readManifest(storage);
  if (!manifest) return [];
  const chunks = await Promise.all(Array.from({ length: manifest.count }, (_, i) => storage.getItemAsync(`${PREFIX}-${manifest.id}-${i}`)));
  if (chunks.some(chunk => chunk === null)) return [];
  try { return normalizeCart(JSON.parse(chunks.join(''))); } catch { return []; }
}

async function saveCartNow(lines: PersistedCartLine[], storage: CartStorageAdapter) {
  const previous = await readManifest(storage);
  const serialized = JSON.stringify(normalizeCart(lines));
  const chunks = utf8Chunks(serialized);
  const previousSequence = Number.parseInt(previous?.id.split('-').pop() || '0', 36) || 0;
  generationCounter = Math.max(generationCounter + 1, previousSequence + 1);
  const id = `${Date.now().toString(36)}-${generationCounter.toString(36)}`;
  const keys = chunks.map((_, index) => `${PREFIX}-${id}-${index}`);
  try {
    for (let i = 0; i < chunks.length; i++) await storage.setItemAsync(keys[i], chunks[i]);
    await storage.setItemAsync(ACTIVE_KEY, JSON.stringify({ id, count: chunks.length }));
  } catch (error) {
    await Promise.all(keys.map(key => storage.deleteItemAsync(key).catch(() => undefined)));
    throw error;
  }
  if (previous) await Promise.all(Array.from({ length: previous.count }, (_, i) => storage.deleteItemAsync(`${PREFIX}-${previous.id}-${i}`).catch(() => undefined)));
}

export function saveCart(lines: PersistedCartLine[], storage: CartStorageAdapter = SecureStore): Promise<void> {
  const snapshot = normalizeCart(lines);
  writeQueue = writeQueue.catch(() => undefined).then(() => saveCartNow(snapshot, storage));
  return writeQueue;
}
