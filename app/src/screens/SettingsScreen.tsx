import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Switch, Text, useWindowDimensions, View } from 'react-native';
import { pickImage } from '../services/pickImage';
import { Avatar, Button, Card } from '../components/UI';
import { Chip, Field, FormMessage } from '../components/Form';
import { useApp } from '../context/AppContext';
import {
  confirmEmailChange,
  deleteMyAccount,
  errorMessage,
  removeAvatar,
  requestEmailChange,
  uploadAvatar,
} from '../api/bewelcomeApi';
import { breakpoints, colors, radii } from '../theme/tokens';
import { HostingStatus } from '../types/models';

export function SettingsScreen() {
  const { width } = useWindowDimensions();
  const isDesktop = width >= breakpoints.desktop;
  const { me, setHostingStatus, setMaxGuests, togglePush, logout, backendOnline, navigate, reload } = useApp();
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoMessage, setPhotoMessage] = useState<string | null>(null);
  const [pushMessage, setPushMessage] = useState<string | null>(null);

  const changePhoto = async () => {
    setPhotoMessage(null);
    const file = await pickImage({ square: true });
    if (!file) return;
    setPhotoBusy(true);
    try {
      await uploadAvatar(file);
      await reload();
    } catch (e) {
      setPhotoMessage(errorMessage(e));
    } finally {
      setPhotoBusy(false);
    }
  };

  const deletePhoto = async () => {
    setPhotoBusy(true);
    setPhotoMessage(null);
    try {
      await removeAvatar();
      await reload();
    } catch (e) {
      setPhotoMessage(errorMessage(e));
    } finally {
      setPhotoBusy(false);
    }
  };

  const statuses: { key: HostingStatus; title: string; sub: string; dot: string }[] = [
    { key: 'yes', title: 'Yes, I can host', sub: 'Visible in host search', dot: colors.green },
    { key: 'maybe', title: 'Maybe', sub: 'Depends on dates', dot: colors.amber },
    { key: 'no', title: 'Not right now', sub: 'Meetups only', dot: colors.subtle },
  ];

  return (
    <ScrollView contentContainerStyle={[styles.scroll, isDesktop && styles.scrollDesktop]}>
      <View>
        <Text style={styles.title}>Hosting &amp; Preferences</Text>
        <Text style={styles.sub}>Control your hosting status, alerts, and account settings.</Text>
      </View>

      <Card style={styles.profileCard}>
        <Avatar initials={me.initials} color={colors.brand} size={52} uri={me.avatarUrl} />
        <View style={{ flex: 1 }}>
          <Text style={styles.name}>{me.name}</Text>
          <Text style={styles.sub}>
            @{me.username} · {me.city}, {me.country}
          </Text>
        </View>
        <View style={{ gap: 8 }}>
          <Button label="Edit Profile" variant="ink" size="sm" onPress={() => navigate('editProfile')} />
          <Button label={photoBusy ? 'Saving…' : 'Change Photo'} variant="outline" size="sm" onPress={changePhoto} disabled={photoBusy} />
          {me.avatarUrl ? <Button label="Remove Photo" variant="ghost" size="sm" onPress={deletePhoto} disabled={photoBusy} /> : null}
          <Button label="Log Out" variant="outline" size="sm" onPress={logout} />
        </View>
      </Card>
      <FormMessage text={photoMessage} />

      {/* 3-State Hosting Availability */}
      <Card style={{ gap: 12 }}>
        <Text style={styles.sectionTitle}>Hosting Availability</Text>
        <View style={styles.statusGrid}>
          {statuses.map((s) => {
            const active = me.accommodation === s.key;
            return (
              <Pressable
                key={s.key}
                onPress={() => setHostingStatus(s.key)}
                style={[styles.statusCard, active && styles.statusCardActive]}
              >
                <View style={[styles.dot, { backgroundColor: s.dot }]} />
                <Text style={styles.statusTitle}>{s.title}</Text>
                <Text style={styles.statusSub}>{s.sub}</Text>
              </Pressable>
            );
          })}
        </View>

        <View style={styles.prefRow}>
          <View>
            <Text style={styles.prefTitle}>Max Guests</Text>
            <Text style={styles.prefSub}>Maximum travelers you can host at once</Text>
          </View>
          <View style={styles.stepper}>
            <Pressable onPress={() => setMaxGuests(me.maxGuests - 1)} style={styles.stepBtn}>
              <Text style={styles.stepTxt}>−</Text>
            </Pressable>
            <Text style={styles.stepVal}>{me.maxGuests}</Text>
            <Pressable onPress={() => setMaxGuests(me.maxGuests + 1)} style={styles.stepBtn}>
              <Text style={styles.stepTxt}>+</Text>
            </Pressable>
          </View>
        </View>
      </Card>

      {/* Notifications & Language */}
      <Card style={{ gap: 14 }}>
        <View style={styles.prefRow}>
          <View style={{ flex: 1 }}>
            <Text style={styles.prefTitle}>Push Notifications</Text>
            <Text style={styles.prefSub}>New messages, hosting requests and replies in threads you follow</Text>
          </View>
          <Switch
            value={me.pushEnabled}
            onValueChange={async () => setPushMessage(await togglePush())}
            trackColor={{ true: colors.brand, false: '#CBD5E1' }}
          />
        </View>
        <FormMessage text={pushMessage} />

        <View style={styles.divider} />

        <View style={styles.prefRow}>
          <View>
            <Text style={styles.prefTitle}>Interface Language</Text>
            <Text style={styles.prefSub}>305+ community-translated languages</Text>
          </View>
          <Text style={styles.valuePill}>{me.language}</Text>
        </View>

        <View style={styles.divider} />

        <View style={styles.prefRow}>
          <View>
            <Text style={styles.prefTitle}>Local Backend Status</Text>
            <Text style={styles.prefSub}>The BeWelcome GraphQL server</Text>
          </View>
          <Text
            style={[
              styles.valuePill,
              backendOnline ? { backgroundColor: colors.greenSoft, color: colors.greenText } : {},
            ]}
          >
            {backendOnline === null ? 'Checking...' : backendOnline ? 'Connected' : 'Offline Mode'}
          </Text>
        </View>
      </Card>

      <EmailCard />
      <DeleteAccountCard onDeleted={logout} />
    </ScrollView>
  );
}

/** Changing the email address: the new one gets a mail with a key, which confirms it. */
function EmailCard() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [key, setKey] = useState('');
  const [waiting, setWaiting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; tone: 'error' | 'success' } | null>(null);

  const run = async (action: () => Promise<string>) => {
    setBusy(true);
    setMessage(null);
    try {
      setMessage({ text: await action(), tone: 'success' });
    } catch (e) {
      setMessage({ text: errorMessage(e), tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card style={{ gap: 10 }}>
      <Text style={styles.sectionTitle}>Email Address</Text>
      {!waiting ? (
        <>
          <Field label="New email address" value={email} onChangeText={setEmail} autoCapitalize="none" keyboardType="email-address" autoComplete="email" />
          <Field label="Current password" value={password} onChangeText={setPassword} secureTextEntry autoComplete="current-password" />
          <Button
            label={busy ? 'Sending…' : 'Change Email'}
            variant="ink"
            size="sm"
            disabled={busy || !email.trim() || !password}
            onPress={() =>
              run(async () => {
                await requestEmailChange(email.trim(), password);
                setPassword('');
                setWaiting(true);
                return `We sent a key to ${email.trim()}. Enter it below to finish.`;
              })
            }
          />
        </>
      ) : (
        <>
          <Field label="Key from the mail" value={key} onChangeText={setKey} autoCapitalize="none" autoCorrect={false} />
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <Button
              label={busy ? 'Checking…' : 'Confirm'}
              variant="ink"
              size="sm"
              disabled={busy || !key.trim()}
              onPress={() =>
                run(async () => {
                  const address = await confirmEmailChange(key.trim());
                  setWaiting(false);
                  setKey('');
                  setEmail('');
                  return `Your email address is now ${address}.`;
                })
              }
            />
            <Button label="Back" variant="ghost" size="sm" onPress={() => setWaiting(false)} />
          </View>
        </>
      )}
      <FormMessage text={message?.text ?? null} tone={message?.tone} />
    </Card>
  );
}

/** Deleting the account, with the password; logs out when done. */
function DeleteAccountCard({ onDeleted }: { onDeleted: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [feedback, setFeedback] = useState('');
  const [removeNow, setRemoveNow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await deleteMyAccount(password, feedback, removeNow);
      await onDeleted();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <Card style={{ gap: 10 }}>
      <Text style={styles.sectionTitle}>Delete Account</Text>
      {!open ? (
        <View style={styles.prefRow}>
          <Text style={[styles.prefSub, { flex: 1 }]}>Leave BeWelcome. You can't log in afterwards.</Text>
          <Button label="Delete Account…" variant="outline" size="sm" onPress={() => setOpen(true)} />
        </View>
      ) : (
        <>
          <Text style={styles.prefSub}>
            Your profile disappears now. Your private data is removed after a year, or right away if you choose so below.
          </Text>
          <Field label="Why are you leaving? (optional)" value={feedback} onChangeText={setFeedback} multiline />
          <Chip label="Remove my data right away" selected={removeNow} onPress={() => setRemoveNow(!removeNow)} />
          <Field label="Password" value={password} onChangeText={setPassword} secureTextEntry autoComplete="current-password" />
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <Button label={busy ? 'Deleting…' : 'Delete My Account'} variant="brand" size="sm" disabled={busy || !password} onPress={submit} />
            <Button label="Cancel" variant="ghost" size="sm" onPress={() => setOpen(false)} />
          </View>
          <FormMessage text={error} />
        </>
      )}
    </Card>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: 16, gap: 16, paddingBottom: 28 },
  scrollDesktop: { padding: 28, maxWidth: 820, width: '100%', alignSelf: 'center' },
  title: { fontSize: 22, fontWeight: '800', color: colors.ink },
  sub: { fontSize: 13, color: colors.muted, marginTop: 2 },
  profileCard: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  name: { fontSize: 16, fontWeight: '800', color: colors.ink },
  sectionTitle: { fontSize: 14, fontWeight: '800', color: colors.ink },
  statusGrid: { flexDirection: 'row', gap: 10 },
  statusCard: {
    flex: 1,
    borderRadius: radii.md,
    borderWidth: 1.5,
    borderColor: colors.borderStrong,
    padding: 12,
    alignItems: 'center',
    gap: 5,
  },
  statusCardActive: {
    borderColor: colors.green,
    backgroundColor: colors.greenSoft,
  },
  dot: { width: 10, height: 10, borderRadius: 5 },
  statusTitle: { fontSize: 12, fontWeight: '700', color: colors.ink, textAlign: 'center' },
  statusSub: { fontSize: 10, color: colors.muted, textAlign: 'center' },
  prefRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingTop: 4,
  },
  prefTitle: { fontSize: 13, fontWeight: '700', color: colors.ink },
  prefSub: { fontSize: 11, color: colors.muted, marginTop: 2 },
  stepper: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  stepBtn: {
    width: 30,
    height: 30,
    borderRadius: 9,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepTxt: { fontSize: 16, fontWeight: '700', color: colors.ink },
  stepVal: { fontSize: 14, fontWeight: '800', color: colors.ink },
  divider: { height: 1, backgroundColor: colors.border },
  valuePill: {
    backgroundColor: colors.surfaceAlt,
    color: colors.ink,
    fontSize: 12,
    fontWeight: '700',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: radii.md,
    overflow: 'hidden',
  },
});
