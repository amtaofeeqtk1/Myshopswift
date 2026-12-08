import React,{memo,useEffect,useRef,useState} from 'react';
import {ActivityIndicator,Animated,FlatList,Image,Keyboard,Platform,ScrollView,StyleSheet,Text,TextInput,TouchableOpacity,View} from 'react-native';
import {Ionicons} from '@expo/vector-icons';
import {imageUrl} from './api';
import {CHIPS,Card,MAX_INPUT,MAX_QTY,money} from './assistantLogic';
import type {ChatItem} from './useAssistant';

const C={navy:'#0F2A6B',navy2:'#0A1F52',orange:'#FF6B00',rust:'#C2410C',green:'#2F6E4E',line:'#DCE3EF',pale:'#EBF0F8',paper:'#F7F9FC'};
type AddResult={ok:true}|{ok:false;error:string};
type Props={
  items:ChatItem[];draft:string;setDraft:(t:string)=>void;loading:boolean;
  onSend:(t:string)=>void;onRetry:()=>void;onReset:()=>void;
  onOpenProduct:(c:Card)=>void;onAddCard:(c:Card,qty:number,brand:string)=>AddResult;onViewBasket:()=>void;
  scrollProps:any;restoring:boolean;
};

// Fades/slides each new message in.
function Appear({children}:{children:React.ReactNode}){
  const v=useRef(new Animated.Value(0)).current;
  useEffect(()=>{Animated.timing(v,{toValue:1,duration:220,useNativeDriver:true}).start()},[]);
  return <Animated.View style={{opacity:v,transform:[{translateY:v.interpolate({inputRange:[0,1],outputRange:[8,0]})}]}}>{children}</Animated.View>;
}
function TypingDots(){
  const a=useRef(new Animated.Value(0)).current;
  useEffect(()=>{const loop=Animated.loop(Animated.timing(a,{toValue:1,duration:900,useNativeDriver:true}));loop.start();return()=>loop.stop()},[]);
  return <View accessibilityLabel="Assistant is typing" accessibilityRole="progressbar" style={s.typing}>{[0,1,2].map(i=><Animated.View key={i} style={[s.dot,{opacity:a.interpolate({inputRange:[0,.33*i||.001,Math.min(.33*i+.33,.99),1],outputRange:[.3,.3,1,.3]})}]}/>)}</View>;
}

// One recommended product, drawn from the record the server returned (never from model text).
const ProductCard=memo(function ProductCard({p,onOpen,onAdd}:{p:Card;onOpen:(c:Card)=>void;onAdd:(c:Card,q:number,b:string)=>AddResult}){
  const [qty,setQty]=useState(1),[brand,setBrand]=useState(''),[note,setNote]=useState<{ok:boolean;text:string}|null>(null);
  const sold=!p.available;
  const add=()=>{
    if(p.brands.length&&!brand){setNote({ok:false,text:'Please select a brand.'});return}
    const r=onAdd(p,qty,brand);
    setNote(r.ok?{ok:true,text:`Added ${qty} to your basket.`}:{ok:false,text:r.error});
  };
  return <View style={s.card}>
    <TouchableOpacity accessibilityRole="button" accessibilityLabel={`View ${p.name}`} onPress={()=>onOpen(p)}>
      <View style={s.thumb}>{p.image?<Image source={{uri:imageUrl(p.image)}} style={s.thumbImg} resizeMode="contain"/>:null}{sold&&<Text style={s.soldBadge}>SOLD OUT</Text>}</View>
      <Text numberOfLines={2} style={s.cardName}>{p.name}</Text>
      {!!p.category&&<Text numberOfLines={1} style={s.cardMeta}>{p.category}</Text>}
      <View style={s.priceRow}><Text style={s.price}>{money(p.price)}</Text>{p.oldPrice?<Text style={s.oldPrice}>{money(p.oldPrice)}</Text>:null}</View>
      <Text style={[s.stock,{color:sold?C.rust:C.green}]}>{sold?'Out of stock':'In stock'}</Text>
    </TouchableOpacity>
    {p.brands.length>0&&<ScrollView horizontal showsHorizontalScrollIndicator={false} style={{marginTop:6}}>{p.brands.map(b=><TouchableOpacity key={b} accessibilityRole="button" accessibilityState={{selected:brand===b}} onPress={()=>{setBrand(b);setNote(null)}} style={[s.brandChip,brand===b&&s.brandChipOn]}><Text style={[s.brandText,brand===b&&{color:'#fff'}]}>{b}</Text></TouchableOpacity>)}</ScrollView>}
    <View style={s.cardActions}>
      <View style={s.stepper}>
        <TouchableOpacity accessibilityLabel="Decrease quantity" hitSlop={{top:8,bottom:8,left:6,right:6}} onPress={()=>setQty(q=>Math.max(1,q-1))} style={s.stepBtn}><Text style={s.stepText}>–</Text></TouchableOpacity>
        <Text accessibilityLiveRegion="polite" style={s.qty}>{qty}</Text>
        <TouchableOpacity accessibilityLabel="Increase quantity" hitSlop={{top:8,bottom:8,left:6,right:6}} onPress={()=>setQty(q=>Math.min(MAX_QTY,q+1))} style={s.stepBtn}><Text style={s.stepText}>+</Text></TouchableOpacity>
      </View>
      <TouchableOpacity accessibilityRole="button" accessibilityLabel={`Add ${p.name} to basket`} disabled={sold} onPress={add} style={[s.addBtn,sold&&{opacity:.45}]}><Text style={s.addText}>{sold?'Sold out':'Add to basket'}</Text></TouchableOpacity>
    </View>
    {note&&<Text accessibilityLiveRegion="polite" style={[s.note,{color:note.ok?C.green:C.rust}]}>{note.text}</Text>}
  </View>;
});

const Row=memo(function Row({item,onRetry,onOpenProduct,onAddCard,onViewBasket}:{item:ChatItem}&Pick<Props,'onRetry'|'onOpenProduct'|'onAddCard'|'onViewBasket'>){
  if(item.kind==='cards')return <Appear><ScrollView horizontal showsHorizontalScrollIndicator={false} snapToInterval={270} decelerationRate="fast" contentContainerStyle={s.cards}>{item.products.map(p=><ProductCard key={p.id} p={p} onOpen={onOpenProduct} onAdd={onAddCard}/>)}</ScrollView></Appear>;
  if(item.kind==='user')return <Appear><View style={[s.bubble,s.user]}><Text selectable style={s.userText}>{item.text}</Text></View></Appear>;
  if(item.kind==='notice')return <Appear><View style={[s.bubble,s.notice]}><Text style={s.noticeText}>{item.text}</Text>{item.basket&&<TouchableOpacity accessibilityRole="button" onPress={onViewBasket} style={{paddingVertical:6}}><Text style={s.link}>View basket</Text></TouchableOpacity>}</View></Appear>;
  if(item.kind==='error')return <Appear><View style={[s.bubble,s.error]} accessibilityLiveRegion="polite"><Text style={s.errorText}>{item.text}</Text>{item.canRetry&&<TouchableOpacity accessibilityRole="button" accessibilityLabel="Try again" onPress={onRetry} style={s.retry}><Text style={s.retryText}>Try again</Text></TouchableOpacity>}</View></Appear>;
  return <Appear><View style={[s.bubble,s.bot]}><Text selectable style={s.botText}>{item.text}</Text></View></Appear>;
});

export default function AssistantScreen(p:Props){
  const box=useRef<any>(null),[pad,setPad]=useState(0);
  // Lifts the input above the keyboard by measuring the real overlap, so it works on iOS, and on Android
  // whether or not the window resizes (and needs no safe-area library).
  useEffect(()=>{
    const ios=Platform.OS==='ios';
    const show=Keyboard.addListener(ios?'keyboardWillChangeFrame':'keyboardDidShow',(e:any)=>{if(box.current&&box.current.measureInWindow)box.current.measureInWindow((_x:number,y:number,_w:number,h:number)=>setPad(Math.max(0,y+h-e.endCoordinates.screenY)))});
    const hide=Keyboard.addListener(ios?'keyboardWillHide':'keyboardDidHide',()=>setPad(0));
    return()=>{show.remove();hide.remove()};
  },[]);
  // Keep the newest message in view (unless we are restoring where the customer was reading).
  const first=useRef(true);
  useEffect(()=>{
    const wasFirst=first.current;first.current=false;
    if(wasFirst&&p.restoring)return;
    const t=setTimeout(()=>{const r=p.scrollProps.ref.current;if(r&&r.scrollToEnd)r.scrollToEnd({animated:!wasFirst})},60);
    return()=>clearTimeout(t);
  },[p.items.length,p.loading]);
  const canSend=!!p.draft.trim()&&!p.loading;
  const submit=()=>{if(canSend)p.onSend(p.draft)};
  return <View ref={box} style={[s.screen,{paddingBottom:pad}]}>
    <View style={s.top}>
      <View style={s.avatar}><Text style={s.avatarText}>S</Text></View>
      <View style={{flex:1}}><Text style={s.name}>Swift Assistant</Text><Text style={s.sub}>Products, budgets and brands</Text></View>
      <TouchableOpacity accessibilityRole="button" accessibilityLabel="Start a new chat" onPress={p.onReset} style={s.newChat}><Text style={s.newChatText}>New chat</Text></TouchableOpacity>
    </View>
    <FlatList {...p.scrollProps} data={p.items} keyExtractor={(i:ChatItem)=>String(i.id)} keyboardShouldPersistTaps="handled" contentContainerStyle={s.list}
      renderItem={({item}:{item:ChatItem})=><Row item={item} onRetry={p.onRetry} onOpenProduct={p.onOpenProduct} onAddCard={p.onAddCard} onViewBasket={p.onViewBasket}/>}
      ListFooterComponent={<View>{p.items.length===1&&<View style={s.chips}>{CHIPS.map(c=><TouchableOpacity key={c} accessibilityRole="button" onPress={()=>p.onSend(c)} style={s.chip}><Text style={s.chipText}>{c}</Text></TouchableOpacity>)}</View>}{p.loading&&<TypingDots/>}</View>}/>
    <View style={s.inputRow}>
      <TextInput value={p.draft} onChangeText={p.setDraft} placeholder="Ask for a product, budget or brand" placeholderTextColor="#8a93a5" multiline maxLength={MAX_INPUT} accessibilityLabel="Message" style={s.input} editable onSubmitEditing={submit} blurOnSubmit={false}/>
      <TouchableOpacity accessibilityRole="button" accessibilityLabel="Send message" accessibilityState={{disabled:!canSend}} disabled={!canSend} onPress={submit} style={[s.send,!canSend&&{opacity:.4}]}>{p.loading?<ActivityIndicator color="#fff"/>:<Ionicons name="send" size={20} color="#fff"/>}</TouchableOpacity>
    </View>
  </View>;
}

const s=StyleSheet.create({
  screen:{flex:1,backgroundColor:C.paper},
  top:{flexDirection:'row',alignItems:'center',gap:10,paddingHorizontal:16,paddingVertical:10,borderBottomWidth:1,borderColor:C.line,backgroundColor:'#fff'},
  avatar:{width:38,height:38,borderRadius:19,backgroundColor:C.navy,alignItems:'center',justifyContent:'center'},avatarText:{color:'#fff',fontWeight:'800',fontSize:17},
  name:{color:C.navy,fontWeight:'800',fontSize:15},sub:{color:'#758198',fontSize:12,marginTop:1},
  newChat:{minHeight:44,justifyContent:'center',paddingHorizontal:6},newChatText:{color:C.rust,fontWeight:'700',fontSize:13},
  list:{padding:14,paddingBottom:8,gap:10},
  bubble:{maxWidth:'86%',borderRadius:16,paddingHorizontal:14,paddingVertical:10},
  user:{alignSelf:'flex-end',backgroundColor:C.navy,borderBottomRightRadius:4},userText:{color:'#fff',fontSize:15,lineHeight:21},
  bot:{alignSelf:'flex-start',backgroundColor:'#fff',borderWidth:1,borderColor:C.line,borderBottomLeftRadius:4},botText:{color:'#17233D',fontSize:15,lineHeight:21},
  notice:{alignSelf:'flex-start',backgroundColor:'#EAF4EE',borderWidth:1,borderColor:'#BFDCCB'},noticeText:{color:C.green,fontSize:14,lineHeight:20},link:{color:C.navy,fontWeight:'800',fontSize:14},
  error:{alignSelf:'flex-start',backgroundColor:'#FFF4EE',borderWidth:1,borderColor:C.rust},errorText:{color:'#7a2a08',fontSize:14,lineHeight:20},
  retry:{marginTop:8,minHeight:40,justifyContent:'center',alignSelf:'flex-start',paddingHorizontal:14,borderRadius:8,backgroundColor:C.rust},retryText:{color:'#fff',fontWeight:'700',fontSize:14},
  typing:{alignSelf:'flex-start',flexDirection:'row',gap:5,backgroundColor:'#fff',borderWidth:1,borderColor:C.line,borderRadius:16,paddingHorizontal:14,paddingVertical:14,marginTop:10},dot:{width:7,height:7,borderRadius:4,backgroundColor:C.navy},
  chips:{flexDirection:'row',flexWrap:'wrap',gap:8,marginTop:6},chip:{minHeight:40,justifyContent:'center',paddingHorizontal:12,borderRadius:20,borderWidth:1.5,borderColor:C.navy,backgroundColor:'#fff'},chipText:{color:C.navy,fontSize:13,fontWeight:'600'},
  cards:{gap:10,paddingRight:14},
  card:{width:260,backgroundColor:'#fff',borderWidth:1,borderColor:C.line,borderRadius:14,padding:12},
  thumb:{height:120,borderRadius:10,backgroundColor:C.pale,alignItems:'center',justifyContent:'center',marginBottom:8,overflow:'hidden'},thumbImg:{width:'100%',height:'100%'},
  soldBadge:{position:'absolute',top:8,left:8,backgroundColor:C.rust,color:'#fff',fontSize:10,fontWeight:'800',letterSpacing:.8,paddingHorizontal:6,paddingVertical:2,borderRadius:4},
  cardName:{color:C.navy,fontWeight:'800',fontSize:14,lineHeight:19},cardMeta:{color:'#758198',fontSize:12,marginTop:2},
  priceRow:{flexDirection:'row',alignItems:'baseline',gap:8,marginTop:6},price:{color:C.green,fontWeight:'800',fontSize:17},oldPrice:{color:'#8a93a5',textDecorationLine:'line-through',fontSize:13},stock:{fontSize:12,fontWeight:'700',marginTop:2},
  brandChip:{minHeight:36,justifyContent:'center',paddingHorizontal:12,borderRadius:18,borderWidth:1,borderColor:C.line,marginRight:6,backgroundColor:C.paper},brandChipOn:{backgroundColor:C.navy,borderColor:C.navy},brandText:{color:C.navy,fontSize:13,fontWeight:'600'},
  cardActions:{flexDirection:'row',alignItems:'center',gap:8,marginTop:10},
  stepper:{flexDirection:'row',alignItems:'center',borderWidth:1,borderColor:C.line,borderRadius:22,backgroundColor:C.paper},stepBtn:{width:36,height:40,alignItems:'center',justifyContent:'center'},stepText:{color:C.navy,fontSize:20,fontWeight:'700'},qty:{minWidth:22,textAlign:'center',color:C.navy,fontWeight:'800'},
  addBtn:{flex:1,minHeight:44,borderRadius:10,backgroundColor:C.orange,alignItems:'center',justifyContent:'center',paddingHorizontal:8},addText:{color:'#fff',fontWeight:'800',fontSize:14},
  note:{fontSize:12,marginTop:6,fontWeight:'600'},
  inputRow:{flexDirection:'row',alignItems:'flex-end',gap:8,padding:10,borderTopWidth:1,borderColor:C.line,backgroundColor:'#fff'},
  input:{flex:1,minHeight:44,maxHeight:110,borderWidth:1,borderColor:C.line,borderRadius:22,paddingHorizontal:16,paddingTop:Platform.OS==='ios'?12:10,paddingBottom:Platform.OS==='ios'?12:10,fontSize:15,color:'#17233D',backgroundColor:C.paper},
  send:{width:44,height:44,borderRadius:22,backgroundColor:C.navy,alignItems:'center',justifyContent:'center'}
});
