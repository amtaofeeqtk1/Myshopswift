import { customLineTotalPence, formatQuantityScaled, parsePricePence, parseQuantityScaled, validateCustomQuantity } from './customQuantity';

export type ProductVariation={id:number|string;label?:string;size?:string;sku?:string;price:number;stock:number;enabled?:boolean;available?:boolean;source?:string};
export type CartLine={productId:number|string;qty:number|string;brand?:string;replacement?:string;note?:string;variationId?:number|string|null;size?:string;purchaseMode?:'custom_quantity';customUnit?:string;lineId?:string};

export const discountPercent=(wasPrice:unknown,currentPrice:unknown)=>{
  const original=Number(wasPrice),current=Number(currentPrice);
  if(wasPrice===null||wasPrice===undefined||String(wasPrice).trim()===''||currentPrice===null||currentPrice===undefined||String(currentPrice).trim()==='')return null;
  if(!Number.isFinite(original)||!Number.isFinite(current)||original<=0||current<=0||original<=current)return null;
  const percent=Math.round(((original-current)/original)*100);
  return percent>0?percent:null;
};
export const productDiscount=(product:any)=>Array.isArray(product?.variations)&&product.variations.length?null:discountPercent(product?.old,product?.price);

export const variationAvailable=(variation:ProductVariation|undefined|null,qty=1)=>!!variation&&variation.source!=='jsonb'&&variation.enabled!==false&&variation.available!==false&&Number.isSafeInteger(Number(variation.stock))&&Number(variation.stock)>=qty&&Number(variation.stock)>0;
export const variationForLine=(line:CartLine,product:any)=>Array.isArray(product?.variations)?product.variations.find((v:ProductVariation)=>String(v.id)===String(line.variationId)):undefined;
export const cartLineUnitPrice=(line:CartLine,product:any)=>Number(line.purchaseMode==='custom_quantity'?product?.customQuantity?.unitPrice:variationForLine(line,product)?.price??product?.price)||0;
export const cartLineTotalPence=(line:CartLine,product:any)=>{
  if(!product)return 0;
  if(line.purchaseMode==='custom_quantity'){
    const price=parsePricePence(product.customQuantity?.unitPrice),qty=parseQuantityScaled(line.qty);
    return price===null||qty===null?0:customLineTotalPence(price,qty)||0;
  }
  const price=parsePricePence(cartLineUnitPrice(line,product)),qty=Number(line.qty);
  return price===null||!Number.isSafeInteger(qty)||qty<0?0:price*qty;
};
export const customStockRemaining=(product:any,cart:CartLine[],exceptLineId?:string)=>{
  const stock=parseQuantityScaled(product?.customQuantity?.stockQuantity);
  if(stock===null)return 0;
  const inBasket=cart.filter(line=>line.purchaseMode==='custom_quantity'&&String(line.productId)===String(product?.id)&&line.lineId!==exceptLineId).reduce((sum,line)=>sum+(parseQuantityScaled(line.qty)||0),0);
  return Math.max(0,stock-inBasket);
};
export const customQuantityPurchasable=(product:any)=>{const config=product?.customQuantity;return config?.enabled===true&&validateCustomQuantity(config,config.minQuantity).ok};
export const productPriceLabel=(product:any)=>{
  const prices=(Array.isArray(product?.variations)?product.variations:[]).filter((v:ProductVariation)=>variationAvailable(v)).map((v:ProductVariation)=>Number(v.price)).filter(Number.isFinite).sort((a:number,b:number)=>a-b);
  const hasCustom=customQuantityPurchasable(product);
  const fixed=prices.length>1&&prices[0]!==prices[prices.length-1]?`£${prices[0].toFixed(2)} – £${prices[prices.length-1].toFixed(2)}`:prices.length?`£${prices[0].toFixed(2)}`:Array.isArray(product?.variations)&&product.variations.length?'Out of stock':hasCustom?'':`£${Number(product?.price||0).toFixed(2)}`;
  const customPrice=parsePricePence(product?.customQuantity?.unitPrice);
  const custom=hasCustom&&customPrice!==null&&customPrice>0?`£${Number(product.customQuantity.unitPrice).toFixed(2)} / ${product.customQuantity.unit||'unit'}`:'';
  return [fixed!=='Out of stock'?fixed:'',custom].filter(Boolean).join(' · ')||'Out of stock';
};
export const productSoldOut=(product:any)=>{const hasVariations=!!product?.variations?.length;return product?.available===false||(hasVariations&&!product.variations.some((variation:any)=>variationAvailable(variation))&&!customQuantityPurchasable(product))||(!hasVariations&&product?.customQuantity?.enabled===true&&!customQuantityPurchasable(product))};
export function searchProducts<T extends {name?:string;cat?:string;category?:string;description?:string;tag?:string;tags?:string[];brands?:string[];variations?:{size?:string}[]}>(products:T[],query:string):T[]{
  const terms=String(query||'').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if(!terms.length)return products;
  return products.filter(product=>{
    const searchable=[product.name,product.cat,product.category,product.description,product.tag,...(product.tags||[]),...(product.brands||[]),...(product.variations||[]).map(variation=>variation.size)].filter(Boolean).join(' ').toLowerCase();
    return terms.every(term=>searchable.includes(term));
  });
}
export const basketSubtotalPence=(items:CartLine[],products:any[])=>items.reduce((sum,line)=>{const product=products.find(p=>String(p.id)===String(line.productId));return sum+cartLineTotalPence(line,product)},0);
export const basketSubtotal=(items:CartLine[],products:any[])=>basketSubtotalPence(items,products)/100;
export function unavailableCartLines(items:CartLine[],products:any[]):string[]{
  const unavailable=new Set<string>(),customByProduct=new Map<string,CartLine[]>();
  for(const line of items){
    const product=products.find(p=>String(p.id)===String(line.productId));
    if(!product||product.available===false){unavailable.add(product?.name||'Product');continue;}
    if(line.purchaseMode==='custom_quantity'){
      const key=String(line.productId);if(!customByProduct.has(key))customByProduct.set(key,[]);customByProduct.get(key)!.push(line);continue;
    }
    if(product.variations?.length){
      const variation=variationForLine(line,product),reserved=items.filter(other=>other.purchaseMode!=='custom_quantity'&&String(other.productId)===String(line.productId)&&String(other.variationId)===String(line.variationId)).reduce((n,other)=>n+Number(other.qty||0),0);
      if(!variationAvailable(variation,reserved))unavailable.add(`${product.name} (${variation?.label||variation?.size||line.size||'option'})`);
    }else if(line.variationId)unavailable.add(product.name);
  }
  for(const [id,lines] of customByProduct){
    const product=products.find(p=>String(p.id)===id),config=product?.customQuantity;let total=0,invalid=false;
    for(const line of lines){const checked=validateCustomQuantity(config,line.qty);if(!checked.ok||line.customUnit!==config?.unit){invalid=true;continue;}total+=checked.quantityScaled;}
    const stock=parseQuantityScaled(config?.stockQuantity);
    if(invalid||config?.enabled!==true||stock===null||total>stock)unavailable.add(`${product?.name||'Product'} (custom quantity)`);
  }
  return [...unavailable];
}
export function cartLineUnavailable(line:CartLine,items:CartLine[],products:any[]):boolean{
  const product=products.find(p=>String(p.id)===String(line.productId));
  if(!product||product.available===false)return true;
  if(line.purchaseMode==='custom_quantity'){
    const config=product.customQuantity,lines=items.filter(item=>item.purchaseMode==='custom_quantity'&&String(item.productId)===String(line.productId));
    let total=0;
    for(const item of lines){const checked=validateCustomQuantity(config,item.qty);if(!checked.ok||item.customUnit!==config?.unit)return true;total+=checked.quantityScaled;}
    const stock=parseQuantityScaled(config?.stockQuantity);
    return config?.enabled!==true||stock===null||total>stock;
  }
  if(product.variations?.length){
    const variation=variationForLine(line,product),reserved=items.filter(item=>item.purchaseMode!=='custom_quantity'&&String(item.productId)===String(line.productId)&&String(item.variationId)===String(line.variationId)).reduce((n,item)=>n+Number(item.qty||0),0);
    return !variationAvailable(variation,reserved);
  }
  return !!line.variationId;
}
export const checkoutItems=(items:CartLine[])=>items.map(line=>({productId:line.productId,qty:line.qty,...(line.purchaseMode==='custom_quantity'?{purchaseMode:'custom_quantity',unit:line.customUnit}:line.variationId?{variationId:line.variationId}:{}),brand:line.brand||'',replacement:line.replacement||'',note:line.note||''}));
export const displayQuantity=(line:CartLine)=>line.purchaseMode==='custom_quantity'?formatQuantityScaled(parseQuantityScaled(line.qty)||0):String(line.qty);
export const amountAfterPoints=(total:number,points:number,pointsPerPound:number)=>Math.max(0,Math.round((total-Math.min(total,points/Math.max(1,pointsPerPound)))*100)/100);
export const orderStatusLabel=(status:string)=>({awaiting_payment:'Awaiting payment',pending:'Order placed',processing:'Processing',shipped:'Your order is on the way',delivered:'Delivered',cancelled:'Cancelled'}[status]||status);
export const checkoutMethods=['card','points'] as const;
export const isAllowedMobilePayment=(method:string)=>checkoutMethods.includes(method as any);
export const toUkE164=(raw:string)=>{const digits=String(raw||'').replace(/[\s()-]/g,'');if(/^07\d{9}$/.test(digits))return `+44${digits.slice(1)}`;if(/^\+447\d{9}$/.test(digits))return digits;return null;};
export const ukNationalPhone=(raw:string)=>{const digits=String(raw||'').replace(/[\s()-]/g,'');if(/^\+447\d{9}$/.test(digits))return `0${digits.slice(3)}`;return digits;};
export function paymentReturn(url:string){const parsed=new URL(url);return {orderId:parsed.searchParams.get('order'),sessionId:parsed.searchParams.get('session_id'),cancelled:parsed.searchParams.get('paid')==='0'};}
