import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useApp } from '../context/AppContext';

/** Shows the last error the server returned for an action (a refused request, a rate limit…). */
export function ApiErrorBanner() {
  const { apiError, dismissApiError } = useApp();
  if (!apiError) return null;
  return (
    <View style={styles.banner} accessibilityRole="alert">
      <Text style={styles.text}>{apiError}</Text>
      <Pressable onPress={dismissApiError} hitSlop={10} accessibilityLabel="Dismiss">
        <Text style={styles.close}>✕</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 10,
    backgroundColor: '#FEE2E2',
    borderBottomWidth: 1,
    borderBottomColor: '#FCA5A5',
  },
  text: { flex: 1, fontSize: 13, fontWeight: '600', color: '#991B1B' },
  close: { fontSize: 14, fontWeight: '800', color: '#991B1B' },
});
