import type { CodePurpose } from '@cryptochat/contracts/live';
import type { PropsWithChildren } from 'react';
import {
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { Button, colors, Icon, shared, type Glyph } from '../components/ui';
import { hosted } from './deployment';

const source = 'https://github.com/thanna96/CryptoChat-Next';

// Every statement here describes what the build does, never how safe it is. Check a change against
// docs/decisions.md, docs/privacy.md and docs/m1-review.md.
const features: { icon: Glyph; title: string; body: string }[] = [
  {
    icon: 'people-outline',
    title: 'Just the two of you',
    body: 'Every chat is one-to-one. No groups, no channels, no feed.',
  },
  {
    icon: 'at-outline',
    title: 'Found only by name',
    body: 'People reach you by typing your exact username, and you accept before anyone can write. There is no directory.',
  },
  {
    icon: 'happy-outline',
    title: 'Check who it is',
    body: 'Before the first message, you both compare the same row of emoji and numbers.',
  },
  {
    icon: 'lock-closed-outline',
    title: 'Encrypted before it leaves',
    body: 'Your browser encrypts each message before sending it.',
  },
  {
    icon: 'hourglass-outline',
    title: 'Made to disappear',
    body: 'A message lasts seven days unread, then seven days after it is first read.',
  },
  {
    icon: 'key-outline',
    title: 'One browser, one passphrase',
    body: 'Your account works in one browser at a time. A passphrase encrypts what that browser stores.',
  },
];

const steps = [
  'Get a sign-up code by email.',
  'Pick a username and a passphrase.',
  'Add someone by their exact username.',
  'Compare emoji, then start chatting.',
];

const limits = [
  hosted
    ? 'This is a test build. Its security has not been independently reviewed.'
    : 'This is a local development build. Its security is unproven.',
  'Use invented names and text only.',
  ...(hosted ? ['Codes go to invited addresses only.'] : []),
  'The other person can still copy or photograph what you send.',
  'It runs on the web only and sends no notifications.',
  'Nobody can reset a forgotten passphrase.',
];

/** What a signed-out visitor sees first. */
export function Landing({ start }: { start: (purpose: CodePurpose) => void }) {
  const { width, fontScale } = useWindowDimensions();
  const wide = width / fontScale >= 860;
  const signUp = () => start('sign-up');
  const signIn = () => start('sign-in');
  return (
    <ScrollView style={styles.page} contentContainerStyle={styles.content}>
      <View role="banner" style={[styles.bar, styles.width]}>
        <View style={[shared.row, styles.brand]}>
          <Icon name="chatbubble-ellipses" size={26} color={colors.accent} />
          <Text style={styles.name}>CryptoChat</Text>
        </View>
        <View style={[shared.row, styles.actions]}>
          <Button quiet onPress={signIn}>
            Sign in
          </Button>
          <Button onPress={signUp}>Sign up</Button>
        </View>
      </View>

      <View role="main" style={styles.main}>
        <View style={[styles.width, styles.hero, wide && styles.heroWide]}>
          <View style={[styles.pitch, wide && shared.flex]}>
            <Text role="heading" aria-level={1} style={[styles.headline, wide && styles.large]}>
              Chats that don’t stick around.
            </Text>
            <Text style={styles.lead}>
              Say it to one person. Your browser encrypts it before it leaves, and it’s set to
              disappear a week after it’s read.
            </Text>
            <View style={[shared.row, styles.actions]}>
              <Button onPress={signUp}>Sign up</Button>
              <Button quiet onPress={signIn}>
                Sign in
              </Button>
            </View>
            {hosted && <Text style={shared.sub}>Invited addresses only for now.</Text>}
          </View>
          <View style={wide ? shared.flex : styles.previewNarrow}>
            <Preview />
          </View>
        </View>

        <Section title="How it works">
          <View style={styles.grid}>
            {features.map((feature) => (
              <View key={feature.title} style={styles.feature}>
                <Icon name={feature.icon} size={24} color={colors.accent} />
                <Text role="heading" aria-level={3} style={shared.title}>
                  {feature.title}
                </Text>
                <Text style={styles.copy}>{feature.body}</Text>
              </View>
            ))}
          </View>
        </Section>

        <Section title="Start in four steps">
          <View role="list" style={styles.list}>
            {steps.map((step, index) => (
              <View key={step} role="listitem" style={[shared.row, styles.step]}>
                <View style={styles.number}>
                  <Text style={styles.numberText}>{index + 1}</Text>
                </View>
                <Text style={[styles.copy, shared.flex]}>{step}</Text>
              </View>
            ))}
          </View>
        </Section>

        <Section title="Before you start">
          <View role="list" style={[styles.list, styles.limits]}>
            {limits.map((limit) => (
              <View key={limit} role="listitem" style={[shared.row, styles.limit]}>
                <Icon name="alert-circle-outline" size={20} color={colors.warning} />
                <Text style={[styles.copy, shared.flex]}>{limit}</Text>
              </View>
            ))}
          </View>
          <View style={[shared.row, styles.actions]}>
            <Button onPress={signUp}>Sign up</Button>
          </View>
        </Section>
      </View>

      <View role="contentinfo" style={[styles.width, styles.footer]}>
        <Link to={source}>Source code</Link>
        <Link to={source + '/blob/main/SECURITY.md'}>Security policy</Link>
        <Link to={source + '/blob/main/docs/privacy.md'}>Privacy notes</Link>
      </View>
    </ScrollView>
  );
}

function Section({ title, children }: { title: string } & PropsWithChildren) {
  return (
    <View style={[styles.width, styles.section]}>
      <Text role="heading" aria-level={2} style={styles.heading}>
        {title}
      </Text>
      {children}
    </View>
  );
}

function Link({ to, children }: { to: string; children: string }) {
  return (
    <Pressable
      accessibilityRole="link"
      onPress={() => void Linking.openURL(to)}
      style={styles.link}
    >
      <Text style={styles.linkText}>{children}</Text>
    </Pressable>
  );
}

/** A drawn conversation between two invented people. One picture to a screen reader. */
function Preview() {
  return (
    <View
      role="img"
      aria-label="Example chat between two invented people, Juniper and you"
      style={styles.preview}
    >
      <View aria-hidden style={styles.previewInner}>
        <View style={[shared.row, styles.person]}>
          <View style={styles.initial}>
            <Text style={styles.initialText}>J</Text>
          </View>
          <View>
            <Text style={shared.title}>juniper_test</Text>
            <Text style={shared.sub}>You verified each other</Text>
          </View>
        </View>
        <View style={[styles.bubble, styles.theirs]}>
          <Text style={styles.copy}>Did the moon picnic really happen?</Text>
        </View>
        <View style={[styles.bubble, styles.mine]}>
          <Text style={[styles.copy, styles.mineText]}>
            It did. Ask me before next week, it won’t be here after that.
          </Text>
        </View>
        <Text style={[shared.sub, styles.status]}>Read · 7 days left</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: colors.canvas },
  content: { flexGrow: 1, alignItems: 'center', paddingHorizontal: 18, paddingBottom: 28 },
  width: { width: '100%', maxWidth: 1080 },
  main: { width: '100%', alignItems: 'center', gap: 56 },
  bar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingVertical: 16,
  },
  brand: { gap: 9 },
  name: { fontSize: 20, fontWeight: '700', color: colors.ink, letterSpacing: -0.4 },
  actions: { flexWrap: 'wrap', gap: 10 },
  hero: { gap: 32, paddingTop: 24 },
  heroWide: { flexDirection: 'row', alignItems: 'center', gap: 56, paddingTop: 48 },
  pitch: { gap: 18 },
  headline: {
    fontSize: 38,
    lineHeight: 43,
    fontWeight: '800',
    color: colors.ink,
    letterSpacing: -1.2,
  },
  large: { fontSize: 56, lineHeight: 60, letterSpacing: -2 },
  lead: { fontSize: 18, lineHeight: 28, color: colors.muted, maxWidth: 520 },
  previewNarrow: { width: '100%', maxWidth: 460 },
  preview: {
    backgroundColor: colors.white,
    borderRadius: 24,
    padding: 20,
    boxShadow: '0 18px 60px rgba(25,45,40,0.13)',
  },
  previewInner: { gap: 12 },
  person: { gap: 12, paddingBottom: 6 },
  initial: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.mint,
  },
  initialText: { fontSize: 18, fontWeight: '700', color: colors.accent },
  bubble: { maxWidth: '84%', paddingHorizontal: 15, paddingVertical: 11, borderRadius: 18 },
  theirs: { alignSelf: 'flex-start', backgroundColor: colors.pale, borderBottomLeftRadius: 5 },
  mine: { alignSelf: 'flex-end', backgroundColor: colors.accent, borderBottomRightRadius: 5 },
  mineText: { color: colors.white },
  status: { alignSelf: 'flex-end' },
  section: { gap: 20 },
  heading: { fontSize: 27, fontWeight: '700', color: colors.ink, letterSpacing: -0.7 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 14 },
  feature: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 270,
    gap: 8,
    padding: 20,
    borderRadius: 18,
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.border,
  },
  copy: { fontSize: 16, lineHeight: 23, color: colors.ink },
  list: { gap: 12 },
  step: { gap: 14 },
  number: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.mint,
  },
  numberText: { fontSize: 16, fontWeight: '700', color: colors.accent },
  limits: { backgroundColor: '#FFF3D6', borderRadius: 18, padding: 20 },
  limit: { gap: 11, alignItems: 'flex-start' },
  footer: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    columnGap: 22,
    marginTop: 48,
    paddingTop: 14,
    borderTopWidth: 1,
    borderColor: colors.border,
  },
  link: { minHeight: 44, justifyContent: 'center' },
  linkText: { color: colors.accent, fontWeight: '600', textDecorationLine: 'underline' },
});
