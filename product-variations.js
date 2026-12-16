"use strict";

const MAX_VARIATIONS = 100;
const MAX_LABEL_LENGTH = 80;
const MAX_SKU_LENGTH = 80;

function normalizeVariations(input, productName = "product") {
  if (input === undefined) return undefined;
  if (!Array.isArray(input)) throw new Error(`Variations for ${productName} must be a list`);
  if (input.length > MAX_VARIATIONS) throw new Error(`Too many variations for ${productName}`);
  const ids = new Set();
  return input.map((source, index) => {
    if (!source || typeof source !== "object" || Array.isArray(source)) throw new Error(`Invalid variation ${index + 1} for ${productName}`);
    const id = String(source.id || "").trim();
    const label = String(source.label ?? source.size ?? "").trim();
    if (source.price === undefined || source.price === null || source.price === "" || source.stock === undefined || source.stock === null || source.stock === "") throw new Error(`Each variation for ${productName} needs a price and stock quantity`);
    const price = Number(source.price);
    const stock = Number(source.stock);
    if (!id || id.length > MAX_SKU_LENGTH) throw new Error(`Each variation for ${productName} needs a valid id`);
    if (ids.has(id)) throw new Error(`Variation ids must be unique for ${productName}`);
    ids.add(id);
    if (!label || label.length > MAX_LABEL_LENGTH) throw new Error(`Each variation for ${productName} needs a label of 1 to ${MAX_LABEL_LENGTH} characters`);
    if (!Number.isFinite(price) || price < 0 || Math.abs(Math.round(price * 100) / 100 - price) > 0.000001) throw new Error(`Invalid price for ${label} on ${productName}`);
    if (!Number.isSafeInteger(stock) || stock < 0) throw new Error(`Stock for ${label} on ${productName} must be a whole number of zero or more`);
    if (source.enabled !== undefined && typeof source.enabled !== "boolean") throw new Error(`Invalid enabled status for ${label} on ${productName}`);
    if (source.available !== undefined && typeof source.available !== "boolean") throw new Error(`Invalid availability for ${label} on ${productName}`);
    const enabled = source.enabled !== undefined ? source.enabled : source.available !== false;
    const sku = String(source.sku || "").trim();
    if (sku.length > MAX_SKU_LENGTH) throw new Error(`SKU for ${label} on ${productName} is too long`);
    return { id, label, size: label, price: Math.round(price * 100) / 100, stock, sku, enabled, available: enabled && stock > 0 };
  });
}

function findVariation(product, variationId) {
  if (!Array.isArray(product?.variations)) return null;
  return product.variations.find(variation => String(variation.id) === String(variationId)) || null;
}

function calculateVariationPrice(product, requestedLine) {
  const variations = Array.isArray(product?.variations) ? product.variations : [];
  const variationId = requestedLine?.variationId;
  if (!variations.length) {
    if (variationId !== undefined && variationId !== null && variationId !== "") return { ok: false, reason: "unexpected_variation" };
    return { ok: true, price: Number(product.price), variation: null };
  }
  if (variationId === undefined || variationId === null || variationId === "") return { ok: false, reason: "variation_required" };
  const variation = findVariation(product, variationId);
  if (!variation) return { ok: false, reason: "variation_invalid" };
  if (variation.enabled === false || variation.available === false) return { ok: false, reason: "variation_unavailable", variation };
  const qty = Number(requestedLine.qty);
  if (!Number.isSafeInteger(qty) || qty < 1 || qty > 99) return { ok: false, reason: "invalid_quantity", variation };
  if (!Number.isSafeInteger(Number(variation.stock)) || Number(variation.stock) < qty) return { ok: false, reason: "insufficient_stock", variation };
  return { ok: true, price: Number(variation.price), variation };
}

function decrementVariationStock(products, items) {
  const updates = new Map();
  for (const item of items) {
    if (!item.variationId) continue;
    const product = products.find(row => Number(row.id) === Number(item.productId));
    const variation = findVariation(product, item.variationId);
    if (!variation || variation.enabled === false || !variation.available || variation.stock < item.qty) {
      return { ok: false, product: product?.name || item.name, label: variation?.label || item.size || "option" };
    }
    const key = `${product.id}:${variation.id}`;
    const prior = updates.get(key) || { productId: product.id, variationId: variation.id, qty: 0 };
    prior.qty += item.qty;
    updates.set(key, prior);
  }
  for (const entry of updates.values()) {
    const product = products.find(row => Number(row.id) === Number(entry.productId));
    const variation = findVariation(product, entry.variationId);
    if (variation.stock < entry.qty) return { ok: false, product: product.name, label: variation.label };
  }
  for (const entry of updates.values()) {
    const product = products.find(row => Number(row.id) === Number(entry.productId));
    const variation = findVariation(product, entry.variationId);
    variation.stock -= entry.qty;
    variation.available = variation.enabled !== false && variation.stock > 0;
  }
  return { ok: true };
}

function stripeLineItemsForOrder(items, { pointsUsed = 0, newsletterDiscount = 0, amountDue = 0, pointsValue = 0, deliveryFee = 0 } = {}) {
  if (pointsUsed > 0 || newsletterDiscount > 0) {
    return [{
      price_data: {
        currency: "gbp",
        product_data: { name: `MyShopSwift order${newsletterDiscount ? " (includes newsletter 5% offer)" : ""}${pointsUsed ? ` (£${Number(pointsValue).toFixed(2)} paid with points)` : ""}` },
        unit_amount: Math.round(Number(amountDue) * 100)
      },
      quantity: 1
    }];
  }
  const result = items.map(item => ({
    price_data: {
      currency: "gbp",
      product_data: { name: [item.name, item.variationLabel, item.brand].filter(Boolean).join(" — ") },
      unit_amount: Math.round(Number(item.price) * 100)
    },
    quantity: Number(item.qty)
  }));
  if (deliveryFee > 0) result.push({ price_data: { currency: "gbp", product_data: { name: "Delivery" }, unit_amount: Math.round(Number(deliveryFee) * 100) }, quantity: 1 });
  return result;
}

function restoreVariationStock(products, items) {
  for (const item of items || []) {
    if (!item.variationId) continue;
    const product = products.find(row => Number(row.id) === Number(item.productId));
    const variation = findVariation(product, item.variationId);
    if (!variation) continue; // Product/variation may have been removed after the order snapshot.
    variation.stock = Math.min(Number.MAX_SAFE_INTEGER, variation.stock + Number(item.qty || 0));
    variation.available = variation.enabled !== false && variation.stock > 0;
  }
}

function prepareOrderLineItems(products, requestedItems) {
  const lineItems = [];
  for (const item of requestedItems) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return { ok: false, reason: "invalid_line", name: "Product" };
    const product = products.find(row => String(row.id) === String(item?.productId));
    if (!product) return { ok: false, reason: "product_missing", name: String(item?.productId || "Product") };
    if (product.available === false) return { ok: false, reason: "product_unavailable", name: product.name };
    const requestedQty = Number(item.qty);
    if (!Number.isSafeInteger(requestedQty) || requestedQty < 1) return { ok: false, reason: "invalid_quantity", name: product.name };
    const qty = Math.min(requestedQty, 99);
    const priced = calculateVariationPrice(product, { variationId: item.variationId, qty });
    if (!priced.ok) return { ...priced, name: product.name };
    const availableBrands = Array.isArray(product.brands) ? product.brands.map(b => String(b).trim()).filter(Boolean) : [];
    const brand = typeof item.brand === "string" ? item.brand.trim() : "";
    if (availableBrands.length && !brand) return { ok: false, reason: "brand_required", name: product.name };
    if (brand && !availableBrands.includes(brand)) return { ok: false, reason: "brand_invalid", name: product.name };
    const variation = priced.variation;
    lineItems.push({
      productId: product.id,
      name: product.name,
      price: priced.price,
      qty,
      brand,
      replacement: ["similar", "contact", "refund"].includes(item.replacement) ? item.replacement : "",
      note: typeof item.note === "string" ? item.note.trim().slice(0, 300) : "",
      ...(variation ? { variationId: variation.id, variationLabel: variation.label || variation.size, size: variation.label || variation.size, sku: variation.sku || "" } : {})
    });
  }
  return { ok: true, items: lineItems };
}

module.exports = { calculateVariationPrice, decrementVariationStock, findVariation, normalizeVariations, prepareOrderLineItems, restoreVariationStock, stripeLineItemsForOrder };
