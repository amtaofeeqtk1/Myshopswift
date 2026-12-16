const ADDRESS_FIELDS={
  line1:200,
  line2:200,
  city:100,
  county:100,
  postcode:20,
  country:100,
  accessCode:100,
  deliveryNote:300,
  deliveryPreference:300,
  additionalInstructions:500
};

function sanitizeOrderAddress(address){
  const clean={};
  if(!address||typeof address!=='object'||Array.isArray(address))return clean;
  for(const [field,maxLength] of Object.entries(ADDRESS_FIELDS)){
    const value=address[field];
    if(typeof value==='string'&&value.trim())clean[field]=value.trim().slice(0,maxLength);
  }
  return clean;
}

module.exports={sanitizeOrderAddress};
