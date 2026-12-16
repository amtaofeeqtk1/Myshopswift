export const SHOPPING_SUPPORT_MESSAGE='Hello MyShopSwift, I need assistance with my shopping.';

export function whatsappSupportLinks(rawNumber:string){
  const phone=String(rawNumber||'').replace(/\D/g,'');
  if(!/^\d{8,15}$/.test(phone))return null;
  const text=encodeURIComponent(SHOPPING_SUPPORT_MESSAGE);
  return {
    app:`https://wa.me/${phone}?text=${text}`,
    web:`https://web.whatsapp.com/send?phone=${phone}&text=${text}`
  };
}
