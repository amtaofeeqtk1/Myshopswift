(function(root,factory){
  const api=factory();
  if(typeof module==="object"&&module.exports)module.exports=api;
  if(root)root.MSSCustomQuantityAdmin=api;
})(typeof window!=="undefined"?window:null,function(){
  "use strict";
  const UNITS=Object.freeze(["kg","g","litre","ml","metre","cm","lb","oz"]);
  const MONEY=/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/;
  const QUANTITY=/^(?:0|[1-9]\d*)(?:\.\d{1,3})?$/;

  function fingerprint(config){
    if(!config)return "none";
    const scaled=(value,factor)=>{const n=Number(value);return Number.isFinite(n)?Math.round(n*factor):String(value);};
    return JSON.stringify([config.enabled===true,String(config.unit||""),scaled(config.unitPrice,100),scaled(config.stockQuantity,1000),scaled(config.minQuantity,1000),scaled(config.stepQuantity,1000)]);
  }
  function validate(config){
    if(!config)return null;
    if(!UNITS.includes(config.unit))return "Choose a valid measurement unit";
    if(!MONEY.test(config._raw.priceText)||!Number.isFinite(config.unitPrice)||config.unitPrice<=0||config.unitPrice>99999999.99)return "Enter a unit price greater than £0 and within the supported price range, to the nearest penny";
    if(!QUANTITY.test(config._raw.stockText)||!Number.isFinite(config.stockQuantity)||config.stockQuantity<0||config.stockQuantity>999999999.999)return "Enter non-negative stock within the supported range, with no more than three decimal places";
    if(!QUANTITY.test(config._raw.minimumText)||!Number.isFinite(config.minQuantity)||config.minQuantity<=0||config.minQuantity>999999999.999)return "Enter a minimum quantity greater than zero within the supported range, with no more than three decimal places";
    if(!QUANTITY.test(config._raw.stepText)||!Number.isFinite(config.stepQuantity)||config.stepQuantity<=0||config.stepQuantity>999999999.999)return "Enter an increment greater than zero within the supported range, with no more than three decimal places";
    return null;
  }
  function configForSave(config){
    if(!config)return null;
    return {enabled:config.enabled,unit:config.unit,unitPrice:config.unitPrice,stockQuantity:config.stockQuantity,minQuantity:config.minQuantity,stepQuantity:config.stepQuantity};
  }
  function applyEdited(product,config,edited){
    if(!edited)return product;
    return {...product,customQuantity:configForSave(config),customQuantityEdited:true};
  }
  return {UNITS,fingerprint,validate,configForSave,applyEdited};
});
