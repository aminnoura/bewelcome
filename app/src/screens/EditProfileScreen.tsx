import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { ArrowLeft } from 'lucide-react-native';
import {
  changePassword,
  errorMessage,
  fetchProfileTexts,
  HostOffer,
  HostRestriction,
  PROFILE_TEXTS,
  ProfileTexts,
  saveMyProfileTexts,
  updateMyHosting,
} from '../api/bewelcomeApi';
import { Chip, ChipRow, Field, formStyles, FormMessage, toggled } from '../components/Form';
import { Button, Card } from '../components/UI';
import { useApp } from '../context/AppContext';
import { breakpoints, colors } from '../theme/tokens';

const OFFERS: { key: HostOffer; label: string }[] = [
  { key: 'DINNER', label: 'Dinner' },
  { key: 'GUIDED_TOUR', label: 'Guided tour' },
];
const RESTRICTIONS: { key: HostRestriction; label: string }[] = [
  { key: 'NO_SMOKING', label: 'No smoking' },
  { key: 'NO_ALCOHOL', label: 'No alcohol' },
  { key: 'NO_DRUGS', label: 'No drugs' },
];

type Status = { text: string; tone: 'error' | 'success' } | null;

/** The viewer's profile texts (English), hosting details and password. */
export function EditProfileScreen() {
  const { width } = useWindowDimensions();
  const isDesktop = width >= breakpoints.desktop;
  const { me, navigate, reload } = useApp();

  const [texts, setTexts] = useState<ProfileTexts | null>(null);
  const [textStatus, setTextStatus] = useState<Status>(null);
  const [savingTexts, setSavingTexts] = useState(false);

  const [offers, setOffers] = useState<HostOffer[]>(me.offers);
  const [restrictions, setRestrictions] = useState<HostRestriction[]>(me.restrictions);
  const [interest, setInterest] = useState(me.hostingInterest);
  const [hostingStatus, setHostingStatus] = useState<Status>(null);

  const [currentPw, setCurrentPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [pwStatus, setPwStatus] = useState<Status>(null);

  useEffect(() => {
    fetchProfileTexts(me.id)
      .then(setTexts)
      .catch((e) => setTextStatus({ text: errorMessage(e), tone: 'error' }));
  }, [me.id]);

  const saveTexts = async () => {
    if (!texts) return;
    setSavingTexts(true);
    setTextStatus(null);
    try {
      await saveMyProfileTexts(texts);
      setTextStatus({ text: 'Profile saved.', tone: 'success' });
    } catch (e) {
      setTextStatus({ text: errorMessage(e), tone: 'error' });
    }
    setSavingTexts(false);
  };

  const saveHosting = async () => {
    setHostingStatus(null);
    try {
      await updateMyHosting({ offers, restrictions, hostingInterest: interest });
      await reload();
      setHostingStatus({ text: 'Hosting details saved.', tone: 'success' });
    } catch (e) {
      setHostingStatus({ text: errorMessage(e), tone: 'error' });
    }
  };

  const savePassword = async () => {
    setPwStatus(null);
    if (newPw.length < 8) return setPwStatus({ text: 'Passwords need at least 8 characters.', tone: 'error' });
    try {
      await changePassword(currentPw, newPw);
      setCurrentPw('');
      setNewPw('');
      setPwStatus({ text: 'Password changed.', tone: 'success' });
    } catch (e) {
      setPwStatus({ text: errorMessage(e), tone: 'error' });
    }
  };

  return (
    <ScrollView contentContainerStyle={[styles.scroll, isDesktop && styles.scrollDesktop]}>
      <Pressable onPress={() => navigate('settings')} style={styles.backRow}>
        <ArrowLeft size={16} color={colors.ink} />
        <Text style={styles.backText}>Back to Settings</Text>
      </Pressable>
      <View>
        <Text style={styles.title}>Edit profile</Text>
        <Text style={styles.sub}>What other members read about you, in English.</Text>
      </View>

      <Card style={styles.card}>
        <Text style={styles.kicker}>PROFILE</Text>
        {!texts ? (
          textStatus ? (
            <FormMessage text={textStatus.text} tone={textStatus.tone} />
          ) : (
            <ActivityIndicator color={colors.brand} />
          )
        ) : (
          <>
            {PROFILE_TEXTS.map(({ key, label }) => (
              <Field
                key={key}
                label={label}
                value={texts[key]}
                onChangeText={(v) => setTexts({ ...texts, [key]: v })}
                multiline={key === 'aboutMe' || key === 'houseRules' || key === 'gettingThere'}
              />
            ))}
            {textStatus && <FormMessage text={textStatus.text} tone={textStatus.tone} />}
            <Button label={savingTexts ? 'Saving…' : 'Save profile'} onPress={saveTexts} disabled={savingTexts} />
          </>
        )}
      </Card>

      <Card style={styles.card}>
        <Text style={styles.kicker}>HOSTING</Text>
        <Text style={formStyles.label}>How keen are you to host? ({interest}/10)</Text>
        <ChipRow>
          {Array.from({ length: 10 }, (_, i) => i + 1).map((n) => (
            <Chip key={n} label={String(n)} selected={interest === n} onPress={() => setInterest(n)} />
          ))}
        </ChipRow>
        <Text style={formStyles.label}>I can offer</Text>
        <ChipRow>
          {OFFERS.map((o) => (
            <Chip key={o.key} label={o.label} selected={offers.includes(o.key)} onPress={() => setOffers(toggled(offers, o.key))} />
          ))}
        </ChipRow>
        <Text style={formStyles.label}>House restrictions</Text>
        <ChipRow>
          {RESTRICTIONS.map((r) => (
            <Chip
              key={r.key}
              label={r.label}
              selected={restrictions.includes(r.key)}
              onPress={() => setRestrictions(toggled(restrictions, r.key))}
            />
          ))}
        </ChipRow>
        {hostingStatus && <FormMessage text={hostingStatus.text} tone={hostingStatus.tone} />}
        <Button label="Save hosting details" variant="ink" onPress={saveHosting} />
      </Card>

      <Card style={styles.card}>
        <Text style={styles.kicker}>PASSWORD</Text>
        <Field label="Current password" value={currentPw} onChangeText={setCurrentPw} secureTextEntry autoCapitalize="none" />
        <Field
          label="New password"
          value={newPw}
          onChangeText={setNewPw}
          secureTextEntry
          autoCapitalize="none"
          hint="At least 8 characters."
        />
        {pwStatus && <FormMessage text={pwStatus.text} tone={pwStatus.tone} />}
        <Button label="Change password" variant="outline" onPress={savePassword} disabled={!currentPw || !newPw} />
      </Card>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: 16, gap: 16, paddingBottom: 28 },
  scrollDesktop: { padding: 28, maxWidth: 760, width: '100%', alignSelf: 'center' },
  backRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  backText: { fontSize: 13, fontWeight: '700', color: colors.ink },
  title: { fontSize: 22, fontWeight: '800', color: colors.ink },
  sub: { fontSize: 13, color: colors.muted, marginTop: 2 },
  card: { gap: 12 },
  kicker: { fontSize: 11, fontWeight: '800', letterSpacing: 0.6, color: colors.muted },
});
