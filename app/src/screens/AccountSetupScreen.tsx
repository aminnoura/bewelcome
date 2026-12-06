import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import {
  completeSignup,
  confirmEmail,
  errorMessage,
  Gender,
  resendConfirmation,
} from '../api/bewelcomeApi';
import { BeWelcomeLogo } from '../components/BeWelcomeLogo';
import { Chip, ChipRow, Field, formStyles, FormMessage, toggled } from '../components/Form';
import { PlacePicker } from '../components/PlacePicker';
import { Button, Card } from '../components/UI';
import { useApp } from '../context/AppContext';
import { breakpoints, colors } from '../theme/tokens';
import { LocationSuggestion } from '../types/models';

const LANGUAGES = [
  { code: 'en', name: 'English' },
  { code: 'de', name: 'German' },
  { code: 'fr', name: 'French' },
  { code: 'es', name: 'Spanish' },
  { code: 'it', name: 'Italian' },
  { code: 'nl', name: 'Dutch' },
  { code: 'pt', name: 'Portuguese' },
  { code: 'pl', name: 'Polish' },
  { code: 'ru', name: 'Russian' },
];

/** Reads the key out of a pasted confirmation link (…/members/<username>/confirm/<key>). */
const keyFrom = (input: string) => {
  const m = input.trim().match(/\/confirm\/([^/?#]+)/);
  return m ? decodeURIComponent(m[1]) : input.trim();
};

/**
 * For accounts that haven't finished signing up (MailToConfirm, MailConfirmed): confirm the email
 * address and fill in the details rox needs before the account can be used.
 */
export function AccountSetupScreen() {
  const { width } = useWindowDimensions();
  const isDesktop = width >= breakpoints.desktop;
  const { me, reload, logout, navigate } = useApp();
  const confirmed = me.status === 'MailConfirmed';

  const [confirmInput, setConfirmInput] = useState('');
  const [confirmMsg, setConfirmMsg] = useState<{ text: string; tone: 'error' | 'success' } | null>(null);

  const [name, setName] = useState('');
  const [birthDate, setBirthDate] = useState('');
  const [gender, setGender] = useState<Gender>('OTHER');
  const [place, setPlace] = useState<LocationSuggestion | null>(null);
  const [tongues, setTongues] = useState<string[]>([]);
  const [otherTongues, setOtherTongues] = useState('');
  const [hosts, setHosts] = useState(true);
  const [newsletters, setNewsletters] = useState(false);
  const [localEvents, setLocalEvents] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const doConfirm = async () => {
    setConfirmMsg(null);
    try {
      await confirmEmail(keyFrom(confirmInput));
      setConfirmMsg({ text: 'Your email address is confirmed.', tone: 'success' });
      await reload();
    } catch (e) {
      setConfirmMsg({ text: errorMessage(e), tone: 'error' });
    }
  };

  const doResend = async () => {
    setConfirmMsg(null);
    try {
      await resendConfirmation();
      setConfirmMsg({ text: 'We sent the mail again. Check your spam folder too.', tone: 'success' });
    } catch (e) {
      setConfirmMsg({ text: errorMessage(e), tone: 'error' });
    }
  };

  const submit = async () => {
    setError(null);
    const motherTongues = [
      ...tongues,
      ...otherTongues
        .split(/[\s,]+/)
        .map((c) => c.trim().toLowerCase())
        .filter(Boolean),
    ];
    if (!name.trim()) return setError('Please tell us your name.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(birthDate.trim())) return setError('Enter your birth date as YYYY-MM-DD.');
    if (!place) return setError('Pick the place where you live from the list.');
    if (motherTongues.length === 0) return setError('Pick at least one language you speak natively.');
    setBusy(true);
    try {
      const key = confirmed ? undefined : keyFrom(confirmInput) || undefined;
      await completeSignup({
        name: name.trim(),
        birthDate: birthDate.trim(),
        gender,
        geonameId: place.id,
        motherTongues: [...new Set(motherTongues)],
        accommodation: hosts ? 'yes' : 'no',
        newsletters,
        localEvents,
        registrationKey: key,
      });
      await reload();
      navigate('home');
    } catch (e) {
      setError(errorMessage(e));
    }
    setBusy(false);
  };

  return (
    <ScrollView contentContainerStyle={[styles.scroll, isDesktop && styles.scrollDesktop]}>
      <View style={styles.header}>
        <BeWelcomeLogo color={colors.brand} height={24} />
        <Button label="Log out" variant="ghost" size="sm" onPress={logout} />
      </View>
      <View>
        <Text style={styles.title}>Welcome, {me.username}!</Text>
        <Text style={styles.sub}>Two more steps and your account is ready.</Text>
      </View>

      <Card style={styles.card}>
        <Text style={styles.step}>1 · CONFIRM YOUR EMAIL</Text>
        {confirmed ? (
          <FormMessage text="Your email address is confirmed." tone="success" />
        ) : (
          <>
            <Text style={styles.paragraph}>
              We mailed you a link. Paste it (or the code at its end) here. You can also do this later: your
              account works once the details below are filled in.
            </Text>
            <Field label="Confirmation link or code" value={confirmInput} onChangeText={setConfirmInput} autoCapitalize="none" />
            {confirmMsg && <FormMessage text={confirmMsg.text} tone={confirmMsg.tone} />}
            <View style={styles.row}>
              <Button label="Confirm" onPress={doConfirm} disabled={!confirmInput.trim()} />
              <Button label="Send the mail again" variant="outline" onPress={doResend} />
            </View>
          </>
        )}
      </Card>

      <Card style={styles.card}>
        <Text style={styles.step}>2 · ABOUT YOU</Text>
        <Field label="Your name" value={name} onChangeText={setName} autoComplete="name" />
        <Field
          label="Birth date"
          value={birthDate}
          onChangeText={setBirthDate}
          placeholder="YYYY-MM-DD"
          hint="You need to be 18 or older. Other members only see your age if you allow it."
        />
        <Text style={formStyles.label}>Gender</Text>
        <ChipRow>
          {(['FEMALE', 'MALE', 'OTHER'] as Gender[]).map((g) => (
            <Chip key={g} label={g[0] + g.slice(1).toLowerCase()} selected={gender === g} onPress={() => setGender(g)} />
          ))}
        </ChipRow>

        <PlacePicker label="Where you live" value={place} onChange={setPlace} />

        <Text style={formStyles.label}>Languages you speak natively</Text>
        <ChipRow>
          {LANGUAGES.map((l) => (
            <Chip key={l.code} label={l.name} selected={tongues.includes(l.code)} onPress={() => setTongues(toggled(tongues, l.code))} />
          ))}
        </ChipRow>
        <Field
          label="Other languages (codes)"
          value={otherTongues}
          onChangeText={setOtherTongues}
          autoCapitalize="none"
          placeholder="e.g. sv, tr"
        />

        <Text style={formStyles.label}>Preferences</Text>
        <ChipRow>
          <Chip label="I can host travellers" selected={hosts} onPress={() => setHosts(!hosts)} />
          <Chip label="Tell me about local events" selected={localEvents} onPress={() => setLocalEvents(!localEvents)} />
          <Chip label="Send me the newsletter" selected={newsletters} onPress={() => setNewsletters(!newsletters)} />
        </ChipRow>

        <FormMessage text={error} />
        <Button label={busy ? 'Saving…' : 'Finish sign-up'} onPress={submit} disabled={busy} />
      </Card>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: 16, gap: 16, paddingBottom: 28, backgroundColor: colors.canvas, flexGrow: 1 },
  scrollDesktop: { padding: 28, maxWidth: 680, width: '100%', alignSelf: 'center' },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { fontSize: 22, fontWeight: '800', color: colors.ink },
  sub: { fontSize: 13, color: colors.muted, marginTop: 2 },
  card: { gap: 12 },
  step: { fontSize: 11, fontWeight: '800', letterSpacing: 0.6, color: colors.muted },
  paragraph: { fontSize: 13, color: colors.inkSecondary, lineHeight: 20 },
  row: { flexDirection: 'row', gap: 10, flexWrap: 'wrap' },
});
