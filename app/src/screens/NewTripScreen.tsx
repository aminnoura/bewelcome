import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { ArrowLeft, Trash2 } from 'lucide-react-native';
import { addTrip, errorMessage, LegOption } from '../api/bewelcomeApi';
import { Chip, ChipRow, Field, formStyles, FormMessage, toggled } from '../components/Form';
import { PlacePicker } from '../components/PlacePicker';
import { Button, Card } from '../components/UI';
import { useApp } from '../context/AppContext';
import { breakpoints, colors } from '../theme/tokens';
import { LocationSuggestion } from '../types/models';

interface LegDraft {
  key: number;
  place: LocationSuggestion | null;
  arrival: string;
  departure: string;
  options: LegOption[];
}

const OPTIONS: { key: LegOption; label: string }[] = [
  { key: 'LOOKING_FOR_HOSTS', label: 'Looking for a host' },
  { key: 'MEET_LOCALS', label: 'Want to meet locals' },
  { key: 'PRIVATE', label: 'Private (only me)' },
];
const RADII = [0, 5, 10, 20, 50, 100];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

let nextKey = 1;
const emptyLeg = (): LegDraft => ({ key: nextKey++, place: null, arrival: '', departure: '', options: ['LOOKING_FOR_HOSTS'] });

/** A new trip: a summary and one or more stops. Hosts near the public stops hear about it. */
export function NewTripScreen() {
  const { width } = useWindowDimensions();
  const isDesktop = width >= breakpoints.desktop;
  const { navigate, reloadTrips } = useApp();
  const [summary, setSummary] = useState('');
  const [description, setDescription] = useState('');
  const [travellers, setTravellers] = useState(1);
  const [radius, setRadius] = useState(20);
  const [legs, setLegs] = useState<LegDraft[]>([emptyLeg()]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const updateLeg = (key: number, change: Partial<LegDraft>) =>
    setLegs((prev) => prev.map((l) => (l.key === key ? { ...l, ...change } : l)));

  const submit = async () => {
    setError(null);
    if (!summary.trim()) return setError('Give the trip a title.');
    for (const [i, l] of legs.entries()) {
      const stop = `Stop ${i + 1}`;
      if (!l.place) return setError(`${stop}: pick a place from the list.`);
      if (!DATE.test(l.arrival) || !DATE.test(l.departure)) return setError(`${stop}: enter both dates as YYYY-MM-DD.`);
      if (l.departure < l.arrival) return setError(`${stop}: the departure is before the arrival.`);
      if (l.options.length === 0) return setError(`${stop}: pick at least one option.`);
    }
    setBusy(true);
    try {
      await addTrip({
        summary: summary.trim(),
        description: description.trim(),
        countOfTravellers: travellers,
        invitationRadius: radius,
        legs: legs.map((l) => ({ geonameId: l.place!.id, arrival: l.arrival, departure: l.departure, options: l.options })),
      });
      await reloadTrips();
      navigate('trips');
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <ScrollView contentContainerStyle={[styles.scroll, isDesktop && styles.scrollDesktop]}>
      <Pressable onPress={() => navigate('trips')} style={styles.backRow}>
        <ArrowLeft size={16} color={colors.ink} />
        <Text style={styles.backText}>Back to Trips</Text>
      </Pressable>
      <Text style={styles.title}>New trip</Text>

      <Card style={styles.card}>
        <Field label="Title" value={summary} onChangeText={setSummary} maxLength={150} placeholder="Summer through the Balkans" />
        <Field label="Description" value={description} onChangeText={setDescription} multiline maxLength={4096} />
        <Text style={formStyles.label}>Travellers</Text>
        <ChipRow>
          {[1, 2, 3, 4, 5, 6].map((n) => (
            <Chip key={n} label={n === 6 ? 'More than 5' : String(n)} selected={travellers === n} onPress={() => setTravellers(n)} />
          ))}
        </ChipRow>
        <Text style={formStyles.label}>Tell hosts within</Text>
        <ChipRow>
          {RADII.map((r) => (
            <Chip key={r} label={r === 0 ? 'The place only' : `${r} km`} selected={radius === r} onPress={() => setRadius(r)} />
          ))}
        </ChipRow>
      </Card>

      {legs.map((leg, i) => (
        <Card key={leg.key} style={styles.card}>
          <View style={styles.legHead}>
            <Text style={styles.kicker}>STOP {i + 1}</Text>
            {legs.length > 1 && (
              <Pressable
                onPress={() => setLegs((prev) => prev.filter((l) => l.key !== leg.key))}
                hitSlop={8}
                accessibilityLabel={`Remove stop ${i + 1}`}
              >
                <Trash2 size={16} color={colors.muted} />
              </Pressable>
            )}
          </View>
          <PlacePicker label="Place" value={leg.place} onChange={(place) => updateLeg(leg.key, { place })} />
          <View style={styles.dates}>
            <View style={{ flex: 1 }}>
              <Field label="Arrival" value={leg.arrival} onChangeText={(arrival) => updateLeg(leg.key, { arrival })} placeholder="YYYY-MM-DD" />
            </View>
            <View style={{ flex: 1 }}>
              <Field
                label="Departure"
                value={leg.departure}
                onChangeText={(departure) => updateLeg(leg.key, { departure })}
                placeholder="YYYY-MM-DD"
              />
            </View>
          </View>
          <ChipRow>
            {OPTIONS.map((o) => (
              <Chip
                key={o.key}
                label={o.label}
                selected={leg.options.includes(o.key)}
                onPress={() => updateLeg(leg.key, { options: toggled(leg.options, o.key) })}
              />
            ))}
          </ChipRow>
        </Card>
      ))}

      <Button label="+ Add another stop" variant="outline" onPress={() => setLegs((prev) => [...prev, emptyLeg()])} />
      <FormMessage text={error} />
      <Button label={busy ? 'Saving…' : 'Save trip'} onPress={submit} disabled={busy} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: 16, gap: 14, paddingBottom: 28 },
  scrollDesktop: { padding: 28, maxWidth: 760, width: '100%', alignSelf: 'center' },
  backRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  backText: { fontSize: 13, fontWeight: '700', color: colors.ink },
  title: { fontSize: 22, fontWeight: '800', color: colors.ink },
  card: { gap: 12 },
  kicker: { fontSize: 11, fontWeight: '800', letterSpacing: 0.6, color: colors.muted },
  legHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  dates: { flexDirection: 'row', gap: 10 },
});
