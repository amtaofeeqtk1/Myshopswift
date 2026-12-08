import * as SecureStore from 'expo-secure-store';
const base=(process.env.EXPO_PUBLIC_API_BASE_URL||'').replace(/\/$/,'');
export const imageUrl=(path?:string)=>!path?'':/^https?:\/\//i.test(path)?path:`${base}/${path.replace(/^\//,'')}`;
export async function api(path:string, options:RequestInit={}){
  if(!base)throw new Error('Set EXPO_PUBLIC_API_BASE_URL to your MyShopSwift server URL before using the app.');
  const token=await SecureStore.getItemAsync('session');
  let res:Response;
  try{res=await fetch(`${base}${path}`,{...options,headers:{'Content-Type':'application/json',...(token?{Authorization:`Bearer ${token}`} : {}),...options.headers}})}catch{throw new Error('You appear to be offline. Check your connection and try again.')}
  const body=await res.json().catch(()=>({}));
  if(!res.ok)throw new Error(body.error||'Something went wrong. Please try again.');
  return body;
}
// Like api(), but returns { ok, status, body } instead of throwing on HTTP errors, and supports a
// timeout. Used by the AI assistant, which needs the status code (400 = don't retry, 429/503 =
// busy) and the web client's 45-second limit. api() above is unchanged.
export async function apiRaw(path:string, options:RequestInit={}, timeoutMs=0):Promise<{ok:boolean;status:number;body:any;retryAfter:string|null}>{
  if(!base)throw Object.assign(new Error('Set EXPO_PUBLIC_API_BASE_URL to your MyShopSwift server URL before using the app.'),{kind:'config'});
  const token=await SecureStore.getItemAsync('session');
  const controller=typeof AbortController!=='undefined'?new AbortController():null;
  const timer=controller&&timeoutMs>0?setTimeout(()=>controller.abort(),timeoutMs):null;
  try{
    const res=await fetch(`${base}${path}`,{...options,signal:controller?controller.signal:undefined,headers:{'Content-Type':'application/json',...(token?{Authorization:`Bearer ${token}`}:{}),...options.headers}});
    const body=await res.json().catch(()=>({}));
    return {ok:res.ok,status:res.status,body,retryAfter:res.headers.get('Retry-After')};
  }catch(e:any){
    throw Object.assign(new Error(e&&e.name==='AbortError'?'timeout':'offline'),{kind:e&&e.name==='AbortError'?'timeout':'offline'});
  }finally{if(timer)clearTimeout(timer)}
}
export async function saveSession(token:string){await SecureStore.setItemAsync('session',token,{keychainAccessible:SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY});}
export async function clearSession(){await SecureStore.deleteItemAsync('session');}
