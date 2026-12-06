import React, { useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { ArrowLeft } from 'lucide-react-native';
import { errorMessage, startThread } from '../api/bewelcomeApi';
import { ForumPost } from '../types/models';
import { Chip, ChipRow, Field, formStyles, FormMessage } from '../components/Form';
import { Avatar, Badge, Button, Card } from '../components/UI';
import { useApp } from '../context/AppContext';
import { breakpoints, colors, radii } from '../theme/tokens';

function BackToCommunity() {
  const { navigate } = useApp();
  return (
    <Pressable onPress={() => navigate('community')} style={styles.backRow}>
      <ArrowLeft size={16} color={colors.ink} />
      <Text style={styles.backText}>Back to Community</Text>
    </Pressable>
  );
}

/** One forum thread: its posts, oldest first, and a reply box. */
export function ForumThreadScreen() {
  const { width } = useWindowDimensions();
  const isDesktop = width >= breakpoints.desktop;
  const { selectedThread: thread, threadPosts, postReply } = useApp();
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!thread) {
    return (
      <ScrollView contentContainerStyle={[styles.scroll, isDesktop && styles.scrollDesktop]}>
        <BackToCommunity />
      </ScrollView>
    );
  }

  const send = async () => {
    setBusy(true);
    setError(null);
    const failed = await postReply(thread.id, reply.trim());
    setBusy(false);
    if (failed) setError(failed);
    else setReply('');
  };

  return (
    <ScrollView contentContainerStyle={[styles.scroll, isDesktop && styles.scrollDesktop]}>
      <BackToCommunity />
      <View style={{ gap: 6 }}>
        <Badge label={thread.groupName} tone="brand" />
        <Text style={styles.title}>{thread.title}</Text>
        <Text style={styles.sub}>
          Started by {thread.author} · {thread.replies} {thread.replies === 1 ? 'reply' : 'replies'}
        </Text>
      </View>

      {threadPosts === null ? (
        <ActivityIndicator color={colors.brand} />
      ) : threadPosts.length === 0 ? (
        <Text style={styles.sub}>No posts to show.</Text>
      ) : (
        threadPosts.map((p) => <PostCard key={p.id} threadId={thread.id} post={p} />)
      )}

      <Card style={{ gap: 10 }}>
        <Field label="Your reply" value={reply} onChangeText={setReply} multiline />
        <Text style={styles.time}>You follow the thread when you reply, and get a mail about new posts.</Text>
        <FormMessage text={error} />
        <Button label={busy ? 'Posting…' : 'Post reply'} onPress={send} disabled={busy || !reply.trim()} />
      </Card>
    </ScrollView>
  );
}

/** A post; its author can change it while it is open (until 30 minutes after a reply). */
function PostCard({ threadId, post }: { threadId: number; post: ForumPost }) {
  const { me, editPost } = useApp();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(post.body);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canEdit = post.writerId === me.id && post.editable;

  const save = async () => {
    setBusy(true);
    setError(null);
    const failed = await editPost(threadId, post.id, text.trim());
    setBusy(false);
    if (failed) setError(failed);
    else setEditing(false);
  };

  return (
    <Card style={{ gap: 8 }}>
      <View style={styles.postHead}>
        <Avatar initials={post.initials} color={post.color} size={28} uri={post.avatarUrl} />
        <Text style={styles.author}>{post.author}</Text>
        <Text style={styles.time}>{post.time}</Text>
        {canEdit && !editing ? (
          <Pressable
            onPress={() => {
              setText(post.body);
              setEditing(true);
            }}
          >
            <Text style={styles.editLink}>Edit</Text>
          </Pressable>
        ) : null}
      </View>
      {editing ? (
        <>
          <Field label="Your post" value={text} onChangeText={setText} multiline />
          <FormMessage text={error} />
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <Button label={busy ? 'Saving…' : 'Save'} size="sm" onPress={save} disabled={busy || !text.trim()} />
            <Button label="Cancel" variant="ghost" size="sm" onPress={() => setEditing(false)} />
          </View>
        </>
      ) : (
        <Text style={styles.body}>{post.body}</Text>
      )}
    </Card>
  );
}

/** Starts a discussion in the agora or one of the viewer's groups. */
export function NewThreadScreen() {
  const { width } = useWindowDimensions();
  const isDesktop = width >= breakpoints.desktop;
  const { groups, reloadThreads, navigate } = useApp();
  const [groupId, setGroupId] = useState<number | null>(null);
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mine = groups.filter((g) => g.joined);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await startThread(title.trim(), text.trim(), groupId ?? undefined);
      await reloadThreads();
      navigate('community');
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <ScrollView contentContainerStyle={[styles.scroll, isDesktop && styles.scrollDesktop]}>
      <BackToCommunity />
      <Text style={styles.title}>New discussion</Text>
      <Card style={{ gap: 12 }}>
        <Text style={formStyles.label}>Where</Text>
        <ChipRow>
          <Chip label="Agora (everyone)" selected={groupId === null} onPress={() => setGroupId(null)} />
          {mine.map((g) => (
            <Chip key={g.id} label={g.name} selected={groupId === g.id} onPress={() => setGroupId(g.id)} />
          ))}
        </ChipRow>
        <Field label="Title" value={title} onChangeText={setTitle} maxLength={200} />
        <Field label="Message" value={text} onChangeText={setText} multiline />
        <FormMessage text={error} />
        <Button label={busy ? 'Posting…' : 'Start discussion'} onPress={submit} disabled={busy || !title.trim() || !text.trim()} />
      </Card>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: 16, gap: 14, paddingBottom: 28 },
  scrollDesktop: { padding: 28, maxWidth: 820, width: '100%', alignSelf: 'center' },
  backRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  backText: { fontSize: 13, fontWeight: '700', color: colors.ink },
  title: { fontSize: 20, fontWeight: '800', color: colors.ink, lineHeight: 26 },
  sub: { fontSize: 12, color: colors.muted },
  postHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  author: { fontSize: 13, fontWeight: '700', color: colors.ink, flex: 1 },
  time: { fontSize: 11, color: colors.subtle },
  editLink: { fontSize: 12, fontWeight: '700', color: colors.brand, marginLeft: 8 },
  body: { fontSize: 13, color: colors.inkSecondary, lineHeight: 20, borderRadius: radii.md },
});
