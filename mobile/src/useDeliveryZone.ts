import {useEffect,useState} from 'react';
import {api} from './api';

type Estimate={available:boolean;fee:number;message:string};
const pending:Estimate={available:false,fee:0,message:'Enter your postcode to check delivery.'};

export function useDeliveryZone(postcode:string,subtotal:number,active:boolean):Estimate{
  const [estimate,setEstimate]=useState<Estimate>(pending);
  useEffect(()=>{
    let current=true;
    const value=String(postcode||'').trim();
    setEstimate(value&&active?{...pending,message:'Checking delivery availability…'}:pending);
    if(!active||!value)return()=>{current=false};
    const timer=setTimeout(()=>{
      api(`/api/checkout/delivery-estimate?subtotal=${subtotal}&postcode=${encodeURIComponent(value)}`)
        .then(data=>{if(current)setEstimate({available:true,fee:data.deliveryFee,message:`Delivery zone: ${data.zone.name}${data.deliveryFreeReason?' · '+data.deliveryFreeReason:''}`})})
        .catch(error=>{if(current)setEstimate({...pending,message:error.message||'Could not check delivery.'})});
    },350);
    return()=>{current=false;clearTimeout(timer)};
  },[postcode,subtotal,active]);
  return estimate;
}
