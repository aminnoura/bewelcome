import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Image, Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { deleteGalleryPicture, errorMessage, fetchGallery, GalleryPicture, uploadGalleryPicture } from '../api/bewelcomeApi';
import { pickImage } from '../services/pickImage';
import { Button, Card } from './UI';
import { FormMessage } from './Form';
import { colors, radii } from '../theme/tokens';

/** A member's photos (their rox gallery); on one's own profile also adding and deleting them. */
export function GalleryCard({ memberId, mine }: { memberId: number; mine: boolean }) {
  const [pictures, setPictures] = useState<GalleryPicture[] | null>(null);
  const [open, setOpen] = useState<GalleryPicture | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = () =>
    fetchGallery(memberId)
      .then(setPictures)
      .catch((e) => {
        setPictures([]);
        setError(errorMessage(e));
      });

  useEffect(() => {
    setPictures(null);
    load();
  }, [memberId]);

  const add = async () => {
    setError(null);
    const file = await pickImage();
    if (!file) return;
    setBusy(true);
    try {
      await uploadGalleryPicture(file);
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (picture: GalleryPicture) => {
    setBusy(true);
    setError(null);
    try {
      await deleteGalleryPicture(picture.id);
      setOpen(null);
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card style={{ gap: 12 }}>
      <View style={styles.header}>
        <Text style={styles.kicker}>PHOTOS{pictures ? ` (${pictures.length})` : ''}</Text>
        {mine && <Button label={busy ? 'Uploading…' : 'Add photo'} variant="outline" size="sm" onPress={add} disabled={busy} />}
      </View>
      <FormMessage text={error} />
      {pictures === null ? (
        <ActivityIndicator color={colors.brand} />
      ) : pictures.length === 0 ? (
        <Text style={styles.empty}>{mine ? 'Add photos of your home, your town or your travels.' : 'No photos yet.'}</Text>
      ) : (
        <View style={styles.grid}>
          {pictures.map((p) => (
            <Pressable key={p.id} onPress={() => setOpen(p)} accessibilityRole="imagebutton" accessibilityLabel={p.title || 'Photo'}>
              <Image source={{ uri: p.thumbnailUrl }} style={styles.thumb} />
            </Pressable>
          ))}
        </View>
      )}

      <Modal visible={!!open} transparent animationType="fade" onRequestClose={() => setOpen(null)}>
        <Pressable style={styles.backdrop} onPress={() => setOpen(null)}>
          {open && (
            <Pressable style={styles.viewer} onPress={() => undefined}>
              <Image source={{ uri: open.mediumUrl }} style={styles.medium} resizeMode="contain" />
              {open.title ? <Text style={styles.title}>{open.title}</Text> : null}
              {open.description ? <Text style={styles.empty}>{open.description}</Text> : null}
              <View style={styles.actions}>
                {mine && <Button label={busy ? 'Deleting…' : 'Delete'} variant="outline" size="sm" onPress={() => remove(open)} disabled={busy} />}
                <Button label="Close" variant="ghost" size="sm" onPress={() => setOpen(null)} />
              </View>
            </Pressable>
          )}
        </Pressable>
      </Modal>
    </Card>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  kicker: { fontSize: 11, fontWeight: '800', color: colors.muted, letterSpacing: 0.6 },
  empty: { fontSize: 13, color: colors.muted },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  thumb: { width: 92, height: 92, borderRadius: radii.md, backgroundColor: colors.surfaceAlt },
  backdrop: { flex: 1, backgroundColor: 'rgba(15,23,42,0.7)', alignItems: 'center', justifyContent: 'center', padding: 16 },
  viewer: { backgroundColor: '#fff', borderRadius: radii.md, padding: 12, gap: 8, width: '100%', maxWidth: 560 },
  medium: { width: '100%', aspectRatio: 1, backgroundColor: colors.surfaceAlt, borderRadius: radii.md },
  title: { fontSize: 14, fontWeight: '700', color: colors.ink },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8 },
});
