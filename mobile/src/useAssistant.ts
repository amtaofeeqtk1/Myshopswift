import {useCallback,useEffect,useRef,useState} from 'react';
import {Card,CartAction,HistoryEntry,WELCOME,cleanInput,describeFailure,failureNote,payloadFor,readReply} from './assistantLogic';

// Conversation state for the Shopping Assistant. It lives in App (not in the screen), so leaving the chat to
// look at a product, or pressing Back, never loses the conversation. The server is stateless — exactly like
// the website, the app keeps the history and sends the most recent turns with every message.
export type ChatItem =
  | {id:number;kind:'user'|'bot'|'notice'|'error';text:string;canRetry?:boolean;basket?:boolean}
  | {id:number;kind:'cards';products:Card[]};
type Post=(payload:{messages:HistoryEntry[]})=>Promise<{ok:boolean;status:number;body:any}>;
type Deps={post:Post;applyCartAction:(a:CartAction)=>{ok:true;name:string;qty:number;brand:string}|{ok:false;error:string};getStatus:()=>Promise<{ok:boolean;body:any}>};

export function useAssistant(deps:Deps){
  const welcome=():ChatItem[]=>[{id:1,kind:'bot',text:WELCOME}];
  const [items,setItems]=useState<ChatItem[]>(welcome);
  const [draft,setDraft]=useState('');
  const [loading,setLoading]=useState(false);
  const [enabled,setEnabled]=useState<boolean|null>(null);   // null = not known yet (entry points stay visible)
  const history=useRef<HistoryEntry[]>([]),busy=useRef(false),seq=useRef(2),epoch=useRef(0),alive=useRef(true);
  const latest=useRef(deps);latest.current=deps;            // async work always uses the newest callbacks (current catalogue/basket)
  useEffect(()=>{alive.current=true;return()=>{alive.current=false}},[]);
  const id=()=>seq.current++;

  const run=useCallback(async()=>{
    if(busy.current)return;                                  // no duplicate submissions
    busy.current=true;setLoading(true);
    const mine=epoch.current;
    setItems(list=>list.filter(i=>i.kind!=='error'));
    const stale=()=>mine!==epoch.current||!alive.current;
    try{
      const r=await latest.current.post(payloadFor(history.current));
      if(stale())return;
      if(!r.ok){
        const f=describeFailure(r.status,r.body);
        if(f.disabled)setEnabled(false);
        setItems(list=>[...list,{id:id(),kind:'error',text:f.message,canRetry:f.canRetry}]);
        return;
      }
      const reply=readReply(r.body);
      const add:ChatItem[]=[{id:id(),kind:'bot',text:reply.text||'Here are some options from our catalogue.'}];
      if(reply.products.length)add.push({id:id(),kind:'cards',products:reply.products});
      const notes:string[]=[];
      for(const a of reply.actions){
        const res=latest.current.applyCartAction(a);
        if(res.ok)add.push({id:id(),kind:'notice',text:`Added ${a.quantity} × ${a.name}${a.brand?` (${a.brand})`:''} to your basket.`,basket:true});
        else{add.push({id:id(),kind:'error',text:`I couldn't add ${a.name} to your basket. ${res.error}`});notes.push(failureNote(a.name,res.error))}
      }
      history.current=[...history.current,{...reply.entry,content:(reply.entry.content+(notes.length?' '+notes.join(' '):'')).trim()}];
      setItems(list=>[...list,...add]);
    }catch(e:any){
      if(stale())return;
      const f=describeFailure(undefined,{},e&&e.kind);
      setItems(list=>[...list,{id:id(),kind:'error',text:f.message,canRetry:f.canRetry}]);
    }finally{
      if(!stale()){busy.current=false;setLoading(false)}
    }
  },[]);

  const send=useCallback((text:string)=>{
    const t=cleanInput(text);
    if(!t||busy.current)return false;
    history.current=[...history.current,{role:'user',content:t}];
    setItems(list=>[...list,{id:id(),kind:'user',text:t}]);
    setDraft('');
    void run();
    return true;
  },[run]);
  const retry=useCallback(()=>{void run()},[run]);

  // New chat / signed-out / different customer: forget everything and ignore any reply still in flight.
  const reset=useCallback(()=>{
    epoch.current++;history.current=[];busy.current=false;setLoading(false);setDraft('');seq.current=2;setItems(welcome());
  },[]);

  const refreshStatus=useCallback(async()=>{
    try{const r=await latest.current.getStatus();if(alive.current&&r.ok&&typeof r.body.enabled==='boolean')setEnabled(r.body.enabled)}catch{/* unknown: leave visible, chat explains if it can't connect */}
  },[]);

  return {items,draft,setDraft,loading,enabled,send,retry,reset,refreshStatus,hasConversation:history.current.length>0};
}
