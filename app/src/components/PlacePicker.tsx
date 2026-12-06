import React, { useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { searchLocationsLive } from '../api/bewelcomeApi';
import { colors, radii } from '../theme/tokens';
import { LocationSuggestion } from '../types/models';
import { Field } from './Form';

/** A place search field: type a name, pick one of the matching places. */
export function PlacePicker({
  label,
  value,
  onChange,
}: {
  label: string;
  value: LocationSuggestion | null;
  onChange: (place: LocationSuggestion | null) => void;
}) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<LocationSuggestion[]>([]);
  const latest = useRef(0);

  const search = async (q: string) => {
    setQuery(q);
    onChange(null);
    const ticket = ++latest.current;
    const found = await searchLocationsLive(q);
    // An older, slower search must not replace a newer one's results.
    if (ticket === latest.current) setResults(found);
  };

  return (
    <View style={{ gap: 6 }}>
      <Field label={label} value={value ? value.name : query} onChangeText={search} placeholder="Start typing a city" />
      {!value && results.length > 0 && (
        <View style={styles.list}>
          {results.map((p) => (
            <Pressable
              key={p.id}
              onPress={() => {
                onChange(p);
                setResults([]);
              }}
              style={({ pressed }) => [styles.item, pressed && { backgroundColor: colors.canvas }]}
            >
              <Text style={styles.text}>{p.name}</Text>
            </Pressable>
          ))}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  list: { borderWidth: 1, borderColor: colors.borderStrong, borderRadius: radii.md, overflow: 'hidden' },
  item: { paddingHorizontal: 14, paddingVertical: 10, backgroundColor: colors.surface },
  text: { fontSize: 13, color: colors.ink },
});
