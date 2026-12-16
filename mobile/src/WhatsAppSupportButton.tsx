import React from 'react';
import {Alert,Linking,StyleSheet,Text,TouchableOpacity,View} from 'react-native';
import {Ionicons} from '@expo/vector-icons';
import Constants from 'expo-constants';
import {whatsappSupportLinks} from './whatsapp';

type Props={bottom?:number};

export default function WhatsAppSupportButton({bottom=10}:Props){
  const number=String(Constants.expoConfig?.extra?.whatsappSupportNumber||'');
  const openSupport=async()=>{
    const links=whatsappSupportLinks(number);
    if(!links){Alert.alert('WhatsApp support unavailable','Please contact MyShopSwift using the details on our website.');return;}
    try{await Linking.openURL(links.app);}
    catch{
      Alert.alert('Could not open WhatsApp',["WhatsApp isn't available on this device. You can try WhatsApp Web instead."].join(''),[
        {text:'Cancel',style:'cancel'},
        {text:'Open WhatsApp Web',onPress:()=>{void Linking.openURL(links.web).catch(()=>Alert.alert('Unable to open WhatsApp','Please try again from your browser.'));}}
      ]);
    }
  };
  return <View pointerEvents="box-none" style={[styles.anchor,{bottom}]}>
    <TouchableOpacity accessibilityRole="button" accessibilityLabel="Need help? Contact MyShopSwift on WhatsApp" onPress={()=>{void openSupport()}} style={styles.button} activeOpacity={0.86}>
      <Text style={styles.label}>Need help?</Text>
      <View style={styles.iconCircle}><Ionicons name="logo-whatsapp" size={25} color="#fff"/></View>
    </TouchableOpacity>
  </View>;
}

const styles=StyleSheet.create({
  anchor:{position:'absolute',left:0,right:0,alignItems:'flex-end',paddingRight:16},
  button:{flexDirection:'row',alignItems:'center',gap:9},
  label:{overflow:'hidden',backgroundColor:'#fff',color:'#193454',fontSize:13,fontWeight:'700',paddingHorizontal:13,paddingVertical:10,borderRadius:18,shadowColor:'#102A43',shadowOpacity:0.12,shadowRadius:8,shadowOffset:{width:0,height:3},elevation:4},
  iconCircle:{width:52,height:52,borderRadius:26,alignItems:'center',justifyContent:'center',backgroundColor:'#168A50',borderWidth:3,borderColor:'#fff',shadowColor:'#102A43',shadowOpacity:0.2,shadowRadius:9,shadowOffset:{width:0,height:4},elevation:7}
});
