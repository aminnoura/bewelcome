import React from 'react';
import { Pressable, StyleSheet, Text, TextInput, TextInputProps, View } from 'react-native';
import { colors, radii } from '../theme/tokens';

/** A labelled text input. */
export function Field({
  label,
  hint,
  multiline,
  style,
  ...input
}: TextInputProps & { label: string; hint?: string }) {
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <TextInput
        {...input}
        multiline={multiline}
        placeholderTextColor={colors.subtle}
        style={[styles.input, multiline && styles.multiline, style]}
      />
      {hint ? <Text style={styles.hint}>{hint}</Text> : null}
    </View>
  );
}

/** A toggle pill, for picking one or several options. */
export function Chip({ label, selected, onPress }: { label: string; selected: boolean; onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="checkbox"
      accessibilityState={{ checked: selected }}
      style={[styles.chip, selected && styles.chipOn]}
    >
      <Text style={[styles.chipText, selected && styles.chipTextOn]}>{label}</Text>
    </Pressable>
  );
}

export function ChipRow({ children }: { children: React.ReactNode }) {
  return <View style={styles.chipRow}>{children}</View>;
}

/** An error or success line under a form. */
export function FormMessage({ text, tone = 'error' }: { text: string | null; tone?: 'error' | 'success' }) {
  if (!text) return null;
  return (
    <View style={[styles.msg, tone === 'success' ? styles.msgOk : styles.msgErr]}>
      <Text style={[styles.msgText, { color: tone === 'success' ? colors.greenText : colors.redText }]}>{text}</Text>
    </View>
  );
}

/** Adds or removes a value from a list. */
export function toggled<T>(list: T[], value: T): T[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

export const formStyles = StyleSheet.create({
  label: { fontSize: 12, fontWeight: '700', color: colors.inkSecondary },
});

const styles = StyleSheet.create({
  field: { gap: 6 },
  label: formStyles.label,
  hint: { fontSize: 11, color: colors.muted },
  input: {
    backgroundColor: colors.canvas,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radii.md,
    paddingHorizontal: 14,
    paddingVertical: 11,
    fontSize: 14,
    color: colors.ink,
  },
  multiline: { minHeight: 96, textAlignVertical: 'top' },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: {
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 7,
    backgroundColor: colors.surface,
  },
  chipOn: { backgroundColor: colors.brand, borderColor: colors.brand },
  chipText: { fontSize: 12, fontWeight: '700', color: colors.inkSecondary },
  chipTextOn: { color: colors.white },
  msg: { borderRadius: radii.md, padding: 11, borderWidth: 1 },
  msgErr: { backgroundColor: colors.redSoft, borderColor: '#FECACA' },
  msgOk: { backgroundColor: colors.greenSoft, borderColor: '#BBF7D0' },
  msgText: { fontSize: 12, fontWeight: '600' },
});
