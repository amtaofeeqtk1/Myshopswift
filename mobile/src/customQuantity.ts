export const QUANTITY_SCALE = 1000;
export const SUPPORTED_CUSTOM_QUANTITY_UNITS = ['kg', 'g', 'litre', 'ml', 'metre', 'cm', 'lb', 'oz'] as const;

export function isSupportedCustomQuantityUnit(value: unknown): value is typeof SUPPORTED_CUSTOM_QUANTITY_UNITS[number] {
  return typeof value === 'string' && (SUPPORTED_CUSTOM_QUANTITY_UNITS as readonly string[]).includes(value);
}

export type CustomQuantityConfig = {
  enabled?: boolean;
  unit?: string;
  unitPrice?: number | string;
  stockQuantity?: number | string;
  minQuantity?: number | string;
  stepQuantity?: number | string;
};

export function parseQuantityScaled(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,3}))?$/.exec(String(value).trim());
  if (!match) return null;
  const scaled = Number(match[1]) * QUANTITY_SCALE + Number((match[2] || '').padEnd(3, '0'));
  return Number.isSafeInteger(scaled) ? scaled : null;
}

export function formatQuantityScaled(scaled: number): string {
  if (!Number.isSafeInteger(scaled)) return '';
  const whole = Math.floor(scaled / QUANTITY_SCALE);
  const fraction = String(scaled % QUANTITY_SCALE).padStart(3, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : String(whole);
}

export function parsePricePence(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,2}))?$/.exec(String(value).trim());
  if (!match) return null;
  const pence = Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0'));
  return Number.isSafeInteger(pence) ? pence : null;
}

export function customLineTotalPence(unitPricePence: number, quantityScaled: number): number | null {
  if (!Number.isSafeInteger(unitPricePence) || unitPricePence <= 0 || !Number.isSafeInteger(quantityScaled) || quantityScaled <= 0) return null;
  const product = unitPricePence * quantityScaled;
  if (!Number.isSafeInteger(product)) return null;
  return Math.floor((product + 500) / QUANTITY_SCALE);
}

export function validateCustomQuantity(config: CustomQuantityConfig | null | undefined, value: unknown, availableStockScaled?: number) {
  if (!config || config.enabled !== true) return { ok: false as const, reason: 'unavailable' };
  if (!isSupportedCustomQuantityUnit(config.unit)) return { ok: false as const, reason: 'unsupported_unit' };
  const quantityScaled = parseQuantityScaled(value);
  const minimumScaled = parseQuantityScaled(config.minQuantity);
  const stepScaled = parseQuantityScaled(config.stepQuantity);
  const stockScaled = availableStockScaled === undefined ? parseQuantityScaled(config.stockQuantity) : availableStockScaled;
  const unitPricePence = parsePricePence(config.unitPrice);
  if (quantityScaled === null || quantityScaled <= 0) return { ok: false as const, reason: 'invalid_quantity' };
  if (minimumScaled === null || minimumScaled <= 0 || stepScaled === null || stepScaled <= 0 || stockScaled === null || !Number.isSafeInteger(stockScaled) || stockScaled < 0 || unitPricePence === null || unitPricePence <= 0 || !String(config.unit || '').trim()) return { ok: false as const, reason: 'invalid_configuration' };
  if (quantityScaled < minimumScaled) return { ok: false as const, reason: 'below_minimum' };
  if ((quantityScaled - minimumScaled) % stepScaled !== 0) return { ok: false as const, reason: 'invalid_step' };
  if (quantityScaled > stockScaled) return { ok: false as const, reason: 'insufficient_stock' };
  const lineTotalPence = customLineTotalPence(unitPricePence, quantityScaled);
  if (lineTotalPence === null) return { ok: false as const, reason: 'invalid_total' };
  return { ok: true as const, quantityScaled, quantity: formatQuantityScaled(quantityScaled), unitPricePence, lineTotalPence, lineTotal: lineTotalPence / 100 };
}

export function isCustomQuantityPurchasing(product: any): boolean {
  return product?.customQuantity?.enabled === true;
}
