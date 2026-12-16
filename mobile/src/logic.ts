export type ProductVariation={id:number|string;label?:string;size?:string;sku?:string;price:number;stock:number;enabled?:boolean;available?:boolean};
export type CartLine={productId:number|string;qty:number;brand?:string;replacement?:string;note?:string;variationId?:number|string|null;size?:string};

export const discountPercent=(wasPrice:unknown,currentPrice:unknown)=>{
  const original=Number(wasPrice),current=Number(currentPrice);
  if(wasPrice===null||wasPrice===undefined||String(wasPrice).trim()===''||currentPrice===null||currentPrice===undefined||String(currentPrice).trim()==='')return null;
  if(!Number.isFinite(original)||!Number.isFinite(current)||original<=0||current<=0||original<=current)return null;
  const percent=Math.round(((original-current)/original)*100);
  return percent>0?percent:null;
};
export const productDiscount=(product:any)=>Array.isArray(product?.variations)&&product.variations.length?null:discountPercent(product?.old,product?.price);

export const variationAvailable=(variation:ProductVariation|undefined|null,qty=1)=>!!variation&&variation.enabled!==false&&variation.available!==false&&Number.isSafeInteger(Number(variation.stock))&&Number(variation.stock)>=qty&&Number(variation.stock)>0;
export const variationForLine=(line:CartLine,product:any)=>Array.isArray(product?.variations)?product.variations.find((v:ProductVariation)=>String(v.id)===String(line.variationId)):undefined;
export const cartLineUnitPrice=(line:CartLine,product:any)=>Number(variationForLine(line,product)?.price??product?.price)||0;
export const productPriceLabel=(product:any)=>{
  const prices=(Array.isArray(product?.variations)?product.variations:[]).filter((v:ProductVariation)=>variationAvailable(v)).map((v:ProductVariation)=>Number(v.price)).filter(Number.isFinite).sort((a:number,b:number)=>a-b);
  if(prices.length>1&&prices[0]!==prices[prices.length-1])return `£${prices[0].toFixed(2)} – £${prices[prices.length-1].toFixed(2)}`;
  if(Array.isArray(product?.variations)&&product.variations.length&&!prices.length)return 'Out of stock';
  return `£${Number(prices[0]??product?.price??0).toFixed(2)}`;
};
export function searchProducts<T extends {name?:string;cat?:string;category?:string;description?:string;tag?:string;tags?:string[];brands?:string[];variations?:{size?:string}[]}>(products:T[],query:string):T[]{
  const terms=String(query||'').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if(!terms.length)return products;
  return products.filter(product=>{
    const searchable=[product.name,product.cat,product.category,product.description,product.tag,...(product.tags||[]),...(product.brands||[]),...(product.variations||[]).map(variation=>variation.size)].filter(Boolean).join(' ').toLowerCase();
    return terms.every(term=>searchable.includes(term));
  });
}
export const basketSubtotal=(items:CartLine[],products:any[])=>items.reduce((sum,line)=>{const product=products.find(p=>String(p.id)===String(line.productId));return sum+cartLineUnitPrice(line,product)*line.qty},0);
export const amountAfterPoints=(total:number,points:number,pointsPerPound:number)=>Math.max(0,Math.round((total-Math.min(total,points/Math.max(1,pointsPerPound)))*100)/100);
export const orderStatusLabel=(status:string)=>({awaiting_payment:'Awaiting payment',pending:'Order placed',processing:'Processing',shipped:'Your order is on the way',delivered:'Delivered',cancelled:'Cancelled'}[status]||status);
export const checkoutMethods=['card','points'] as const;
export const isAllowedMobilePayment=(method:string)=>checkoutMethods.includes(method as any);
export const toUkE164=(raw:string)=>{const digits=String(raw||'').replace(/[\s()-]/g,'');if(/^07\d{9}$/.test(digits))return `+44${digits.slice(1)}`;if(/^\+447\d{9}$/.test(digits))return digits;return null;};
export const ukNationalPhone=(raw:string)=>{const digits=String(raw||'').replace(/[\s()-]/g,'');if(/^\+447\d{9}$/.test(digits))return `0${digits.slice(3)}`;return digits;};
export function paymentReturn(url:string){const parsed=new URL(url);return {orderId:parsed.searchParams.get('order'),sessionId:parsed.searchParams.get('session_id'),cancelled:parsed.searchParams.get('paid')==='0'};}
