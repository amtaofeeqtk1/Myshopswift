(function(root,factory){
  const api=factory();
  if(typeof module==="object"&&module.exports)module.exports=api;
  if(root)root.MSSCustomQuantity=api;
})(typeof window!=="undefined"?window:null,function(){
  "use strict";
  const SCALE=1000;
  const SUPPORTED_UNITS=Object.freeze(["kg","g","litre","ml","metre","cm","lb","oz"]);
  function isSupportedUnit(value){return typeof value==="string"&&SUPPORTED_UNITS.includes(value);}
  function parseQuantity(value){
    if(typeof value!=="string"&&typeof value!=="number")return null;
    const m=/^(0|[1-9]\d*)(?:\.(\d{1,3}))?$/.exec(String(value).trim());
    if(!m)return null;
    const scaled=Number(m[1])*SCALE+Number((m[2]||"").padEnd(3,"0"));
    return Number.isSafeInteger(scaled)?scaled:null;
  }
  function formatQuantity(scaled){
    if(!Number.isSafeInteger(scaled))return "";
    const whole=Math.floor(scaled/SCALE),fraction=String(scaled%SCALE).padStart(3,"0").replace(/0+$/g,"");
    return fraction?`${whole}.${fraction}`:String(whole);
  }
  function parsePence(value){
    if(typeof value!=="string"&&typeof value!=="number")return null;
    const m=/^(0|[1-9]\d*)(?:\.(\d{1,2}))?$/.exec(String(value).trim());
    if(!m)return null;
    const pence=Number(m[1])*100+Number((m[2]||"").padEnd(2,"0"));
    return Number.isSafeInteger(pence)?pence:null;
  }
  function lineTotalPence(pricePence,quantityScaled){
    if(!Number.isSafeInteger(pricePence)||pricePence<0||!Number.isSafeInteger(quantityScaled)||quantityScaled<0)return null;
    const total=(BigInt(pricePence)*BigInt(quantityScaled)+500n)/1000n;
    return total<=BigInt(Number.MAX_SAFE_INTEGER)?Number(total):null;
  }
  function sumLineTotalPence(lines,totalForLine){return lines.reduce((sum,line)=>sum+(Number(totalForLine(line))||0),0);}
  function validate(config,quantity,availableStock){
    if(!config||config.enabled!==true)return {ok:false,reason:"unavailable"};
    if(!isSupportedUnit(config.unit))return {ok:false,reason:"unsupported_unit"};
    const qty=parseQuantity(quantity),minimum=parseQuantity(config.minQuantity),step=parseQuantity(config.stepQuantity);
    const stock=availableStock===undefined?parseQuantity(config.stockQuantity):availableStock;
    const pricePence=parsePence(config.unitPrice);
    if(qty===null||qty<=0)return {ok:false,reason:"invalid_quantity"};
    if(minimum===null||minimum<=0||step===null||step<=0||stock===null||!Number.isSafeInteger(stock)||stock<0||pricePence===null||pricePence<=0)return {ok:false,reason:"invalid_configuration"};
    if(qty<minimum)return {ok:false,reason:"below_minimum"};
    if((qty-minimum)%step!==0)return {ok:false,reason:"invalid_step"};
    if(qty>stock)return {ok:false,reason:"insufficient_stock"};
    const totalPence=lineTotalPence(pricePence,qty);
    return totalPence===null?{ok:false,reason:"invalid_total"}:{ok:true,quantityScaled:qty,quantity:formatQuantity(qty),pricePence,lineTotalPence:totalPence,lineTotal:totalPence/100};
  }
  function purchaseModeOf(line){return line?.purchaseMode==="custom_quantity"?"custom_quantity":line?.variationId!==undefined&&line?.variationId!==null&&line?.variationId!==""?"variation":"standard";}
  function samePurchaseMode(a,b){return purchaseModeOf(a)===purchaseModeOf(b);}
  function findMergeableLine(cart,candidate){
    if(purchaseModeOf(candidate)==="custom_quantity")return undefined;
    return cart.find(line=>samePurchaseMode(line,candidate)&&String(line.productId)===String(candidate.productId)&&String(line.variationId||"")===String(candidate.variationId||"")&&String(line.customUnit||"")===String(candidate.customUnit||"")&&(line.brand||"")===(candidate.brand||"")&&(line.replacement||"")===(candidate.replacement||"")&&(line.note||"")===(candidate.note||""));
  }
  function checkoutItemPayload(line){
    return {productId:line.productId,qty:line.qty,...(line.purchaseMode==="custom_quantity"?{purchaseMode:"custom_quantity",unit:line.customUnit}:line.variationId?{variationId:line.variationId}:{}),brand:line.brand||"",replacement:line.replacement||"",note:line.note||""};
  }
  function assistantCustomQuantityRejection(product){return product?.customQuantity?.enabled===true?`Please open ${product.name} and choose a custom quantity before adding it to your basket.`:null;}
  return {SCALE,SUPPORTED_UNITS,assistantCustomQuantityRejection,checkoutItemPayload,findMergeableLine,formatQuantity,isSupportedUnit,lineTotalPence,parsePence,parseQuantity,samePurchaseMode,sumLineTotalPence,validate};
});
