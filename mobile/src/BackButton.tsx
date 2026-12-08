// MyShopSwift mobile — the shared Back button (white-on-header style is not used here: the app header is light).
// Rebuilt from how App.tsx uses it; the original file was not part of the uploaded project.
import React, {createContext} from 'react';
import {StyleSheet, Text, TouchableOpacity} from 'react-native';

export const BackContext = createContext<{goBack: () => void}>({goBack: () => {}});

export default function BackButton({onPress}: {onPress: () => void}) {
  return (
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityLabel="Go back"
      hitSlop={{top: 6, bottom: 6, left: 6, right: 10}}
      onPress={onPress}
      style={styles.btn}
    >
      <Text style={styles.chevron}>‹</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  btn: {width: 48, height: 48, alignItems: 'center', justifyContent: 'center'},
  chevron: {fontSize: 34, lineHeight: 38, color: '#0F2A6B', fontWeight: '600'}
});
