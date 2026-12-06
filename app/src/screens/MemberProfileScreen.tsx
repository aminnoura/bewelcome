import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { ArrowLeft, BedDouble, MapPin, ShieldCheck } from 'lucide-react-native';
import { Avatar, Badge, Button, Card, SegmentedTabs } from '../components/UI';
import { Chip, ChipRow, Field, formStyles, FormMessage, toggled } from '../components/Form';
import { COMMENT_RELATIONS, CommentQuality, CommentRelation, errorMessage, writeComment } from '../api/bewelcomeApi';
import { Member } from '../types/models';
import { GalleryCard } from '../components/GalleryCard';
import { useApp } from '../context/AppContext';
import { breakpoints, colors, radii } from '../theme/tokens';

const QUALITIES: { key: CommentQuality; label: string }[] = [
  { key: 'POSITIVE', label: 'Positive' },
  { key: 'NEUTRAL', label: 'Neutral' },
  { key: 'NEGATIVE', label: 'Negative' },
];

/** Write (or change) the viewer's reference about a member. */
function WriteReference({ member, onDone }: { member: Member; onDone: () => void }) {
  const [quality, setQuality] = useState<CommentQuality>('POSITIVE');
  const [relations, setRelations] = useState<CommentRelation[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setError(null);
    if (relations.length === 0) return setError('Say how you know each other.');
    setBusy(true);
    try {
      await writeComment({ toMemberId: member.id, quality, relations, text: text.trim() });
      onDone();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <View style={styles.refCard}>
      <Text style={formStyles.label}>Your experience</Text>
      <ChipRow>
        {QUALITIES.map((q) => (
          <Chip key={q.key} label={q.label} selected={quality === q.key} onPress={() => setQuality(q.key)} />
        ))}
      </ChipRow>
      <Text style={formStyles.label}>How you know {member.name.split(' ')[0]}</Text>
      <ChipRow>
        {COMMENT_RELATIONS.map((r) => (
          <Chip key={r.key} label={r.label} selected={relations.includes(r.key)} onPress={() => setRelations(toggled(relations, r.key))} />
        ))}
      </ChipRow>
      <Field
        label="Reference"
        value={text}
        onChangeText={setText}
        multiline
        hint={
          quality === 'NEGATIVE'
            ? 'Negative references are checked by the safety team, and you cannot change them afterwards.'
            : 'No email addresses or phone numbers. Writing again changes your earlier reference.'
        }
      />
      <FormMessage text={error} />
      <Button label={busy ? 'Saving…' : 'Save reference'} onPress={submit} disabled={busy || !text.trim()} />
    </View>
  );
}

export function MemberProfileScreen() {
  const { width } = useWindowDimensions();
  const isDesktop = width >= breakpoints.desktop;
  const { selectedHost: m, me, navigate, openRequestForHost, openHostProfileByUsername } = useApp();
  const [tab, setTab] = useState<'about' | 'home' | 'refs' | 'photos'>('about');
  const [writing, setWriting] = useState(false);

  if (!m) {
    return (
      <ScrollView contentContainerStyle={[styles.scroll, isDesktop && styles.scrollDesktop]}>
        <Pressable onPress={() => navigate('explore')} style={styles.backRow}>
          <ArrowLeft size={16} color={colors.ink} />
          <Text style={styles.backText}>Back to Hosts</Text>
        </Pressable>
        <Card style={{ padding: 32, alignItems: 'center', gap: 10 }}>
          <Text style={{ fontSize: 16, fontWeight: '700', color: colors.ink }}>No Member Selected</Text>
          <Text style={{ fontSize: 13, color: colors.muted, textAlign: 'center' }}>
            Find members or hosts on the Explore screen to view their profile.
          </Text>
          <Button label="Search Members" onPress={() => navigate('explore')} />
        </Card>
      </ScrollView>
    );
  }

  return (
    <ScrollView contentContainerStyle={[styles.scroll, isDesktop && styles.scrollDesktop]}>
      <Pressable onPress={() => navigate('explore')} style={styles.backRow}>
        <ArrowLeft size={16} color={colors.ink} />
        <Text style={styles.backText}>Back to Hosts</Text>
      </Pressable>

      {/* Profile Header */}
      <Card style={styles.headerCard}>
        <View style={styles.headerTop}>
          <Avatar
            initials={m.initials}
            color={m.avatarColor}
            size={62}
            uri={m.avatarUrl || (m.username === me.username ? me.avatarUrl : undefined)}
          />
          <View style={{ flex: 1, gap: 4 }}>
            <View style={styles.nameRow}>
              <Text style={styles.name}>{m.name}</Text>
              <Badge
                label={
                  m.accommodation === 'yes'
                    ? `Accepting Guests · Max ${m.maxGuests}`
                    : 'Maybe Hosting'
                }
                tone={m.accommodation === 'yes' ? 'green' : 'amber'}
              />
            </View>
            <View style={styles.metaRow}>
              <MapPin size={13} color={colors.muted} />
              <Text style={styles.metaText}>
                {m.area} · {m.city}, {m.country} · Member since {m.memberSince}
              </Text>
            </View>
            <View style={styles.langRow}>
              {m.languages.map((lang) => (
                <Badge key={lang} label={lang} tone="neutral" />
              ))}
            </View>
          </View>
        </View>

        <View style={styles.ctaRow}>
          <Button
            label="Request to Stay"
            variant="brand"
            onPress={() => openRequestForHost(m)}
            style={{ flex: 1 }}
          />
          <Button
            label="Send Message"
            variant="outline"
            onPress={() => navigate('messages')}
            style={{ flex: 1 }}
          />
        </View>
      </Card>

      {!isDesktop && (
        <SegmentedTabs
          options={[
            { key: 'about', label: 'About' },
            { key: 'home', label: 'My Home' },
            { key: 'refs', label: `Refs (${m.positiveComments})` },
            { key: 'photos', label: 'Photos' },
          ]}
          value={tab}
          onChange={setTab}
        />
      )}

      <View style={[styles.body, isDesktop && styles.bodyDesktop]}>
        {(isDesktop || tab === 'about' || tab === 'home') && (
          <View style={[{ gap: 14 }, isDesktop && { flex: 1 }]}>
            {(isDesktop || tab === 'about') && (
              <Card style={{ gap: 8 }}>
                <Text style={styles.kicker}>ABOUT {m.name.split(' ')[0].toUpperCase()}</Text>
                <Text style={styles.paragraph}>{m.aboutMe}</Text>
              </Card>
            )}

            {(isDesktop || tab === 'home') && (
              <Card style={{ gap: 12 }}>
                <Text style={styles.kicker}>MY HOME &amp; SLEEPING</Text>
                <View style={styles.homeGrid}>
                  <View style={styles.homeBox}>
                    <BedDouble size={16} color={colors.brand} />
                    <Text style={styles.homeLbl}>Sleeping</Text>
                    <Text style={styles.homeVal}>{m.sleeping}</Text>
                  </View>
                  <View style={styles.homeBox}>
                    <ShieldCheck size={16} color={colors.green} />
                    <Text style={styles.homeLbl}>Max Stay</Text>
                    <Text style={styles.homeVal}>{m.maxStay}</Text>
                  </View>
                </View>
                <Text style={styles.rulesText}>{m.houseRules}</Text>
              </Card>
            )}
          </View>
        )}

        {(isDesktop || tab === 'refs') && (
          <Card style={[{ gap: 12 }, isDesktop && { flex: 1 }]}>
            <View style={styles.refsHeader}>
              <Text style={styles.kicker}>TRUST REFERENCES ({m.comments.length})</Text>
              {m.username !== me.username && !writing && (
                <Button label="Write a reference" variant="outline" size="sm" onPress={() => setWriting(true)} />
              )}
            </View>
            {writing && (
              <WriteReference
                member={m}
                onDone={() => {
                  setWriting(false);
                  openHostProfileByUsername(m.username);
                }}
              />
            )}
            {m.comments.length === 0 ? (
              <Text style={styles.paragraph}>No written references yet.</Text>
            ) : (
              m.comments.map((c) => (
                <View key={c.id} style={styles.refCard}>
                  <View style={styles.refTop}>
                    <View style={styles.refAuthorRow}>
                      <Avatar initials={c.fromInitials} color={c.fromColor} size={28} />
                      <Text style={styles.refAuthor}>
                        {c.fromName} · <Text style={{ fontWeight: '400' }}>{c.relation}</Text>
                      </Text>
                    </View>
                    <Text
                      style={[
                        styles.refPositive,
                        c.quality === 'Negative' && { color: colors.redText },
                        c.quality === 'Neutral' && { color: colors.muted },
                      ]}
                    >
                      {c.quality.toUpperCase()}
                    </Text>
                  </View>
                  <Text style={styles.paragraph}>“{c.text}”</Text>
                  <Text style={styles.refDate}>{c.date}</Text>
                </View>
              ))
            )}
          </Card>
        )}
      </View>

      {(isDesktop || tab === 'photos') && m.id > 0 && <GalleryCard memberId={m.id} mine={m.username === me.username} />}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: 16, gap: 16, paddingBottom: 28 },
  scrollDesktop: { padding: 28, maxWidth: 1120, width: '100%', alignSelf: 'center' },
  backRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  backText: { fontSize: 13, fontWeight: '700', color: colors.ink },
  headerCard: { gap: 16 },
  headerTop: { flexDirection: 'row', alignItems: 'flex-start', gap: 14 },
  nameRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  name: { fontSize: 20, fontWeight: '800', color: colors.ink },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  metaText: { fontSize: 12, color: colors.muted },
  langRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 4 },
  ctaRow: { flexDirection: 'row', gap: 10 },
  body: { gap: 14 },
  bodyDesktop: { flexDirection: 'row', alignItems: 'flex-start' },
  kicker: { fontSize: 11, fontWeight: '800', letterSpacing: 0.6, color: colors.muted },
  paragraph: { fontSize: 13, color: colors.inkSecondary, lineHeight: 20 },
  homeGrid: { flexDirection: 'row', gap: 10 },
  homeBox: {
    flex: 1,
    backgroundColor: colors.canvas,
    borderRadius: radii.md,
    padding: 12,
    gap: 4,
  },
  homeLbl: { fontSize: 11, color: colors.muted, fontWeight: '600' },
  homeVal: { fontSize: 13, color: colors.ink, fontWeight: '700' },
  rulesText: { fontSize: 12, color: colors.muted, lineHeight: 18 },
  refsHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  refCard: { backgroundColor: colors.canvas, borderRadius: radii.md, padding: 13, gap: 6 },
  refTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  refAuthorRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  refAuthor: { fontSize: 12, fontWeight: '700', color: colors.ink },
  refPositive: { fontSize: 10, fontWeight: '800', color: colors.greenText },
  refDate: { fontSize: 11, color: colors.subtle },
});
