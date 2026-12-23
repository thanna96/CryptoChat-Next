import type { CodePurpose } from '@cryptochat/contracts/live';
import {
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { Button, colors, Icon, shared, ThemeTool } from '../components/ui';
import { hosted } from './deployment';

const source = 'https://github.com/thanna96/CryptoChat-Next';

// Every statement here describes what the build does, never how safe it is. Check a change against
// docs/decisions.md, docs/privacy.md and docs/m1-review.md.
const facts = [
  {
    title: 'Just the two of you',
    body: 'Every chat is one-to-one. No groups, no channels, no feed.',
  },
  {
    title: 'Found only by name',
    body: 'People reach you by typing your exact username, and you accept before anyone can write. There is no directory.',
  },
  {
    title: 'Encrypted before it leaves',
    body: 'Your browser encrypts each message before sending it.',
  },
  {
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
  const room = width / fontScale;
  const wide = room >= 860;
  const inner = [styles.inner, wide && styles.innerWide];
  const heading = [styles.heading, wide && styles.headingWide];
  const signUp = () => start('sign-up');
  const signIn = () => start('sign-in');
  return (
    <ScrollView style={styles.page} contentContainerStyle={styles.content}>
      <View role="banner" style={styles.hero}>
        <View style={[inner, styles.bar]}>
          <View style={[shared.row, styles.brand]}>
            <Icon name="chatbubble-ellipses" size={room < 480 ? 22 : 26} color={colors.heroInk} />
            <Text style={[styles.name, room < 480 && styles.nameSmall]}>CryptoChat</Text>
          </View>
          <View style={[shared.row, styles.actions, room < 480 && styles.actionsSmall]}>
            <ThemeTool color={colors.heroInk} hover={colors.scrim} />
            <Button hero quiet small={room < 480} onPress={signIn}>
              Sign in
            </Button>
            <Button hero small={room < 480} onPress={signUp}>
              Sign up
            </Button>
          </View>
        </View>
      </View>

      <View role="main">
        <View style={styles.hero}>
          <View style={[inner, styles.opening, wide && styles.openingWide]}>
            <View style={[styles.pitch, wide && styles.pitchWide]}>
              <Text
                role="heading"
                aria-level={1}
                style={[
                  styles.headline,
                  room < 360 && styles.headlineSmall,
                  wide && (room < 1080 ? styles.headlineMedium : styles.headlineWide),
                ]}
              >
                Chats that don’t stick around.
              </Text>
              <Text style={styles.lead}>
                Say it to one person. Your browser encrypts it before it leaves, and it’s set to
                disappear a week after it’s read.
              </Text>
              <View style={[shared.row, styles.actions]}>
                <Button hero onPress={signUp}>
                  Sign up
                </Button>
                <Button hero quiet onPress={signIn}>
                  Sign in
                </Button>
              </View>
              {hosted && <Text style={styles.fine}>Invited addresses only for now.</Text>}
            </View>
            <View style={wide && shared.flex}>
              <Preview />
            </View>
          </View>
        </View>

        <View style={[inner, styles.section, wide && styles.split]}>
          <View style={[styles.words, wide && styles.narrow]}>
            <Text role="heading" aria-level={2} style={heading}>
              {'Read it.\nThen it has a week.'}
            </Text>
            <Text style={styles.about}>
              A message lasts seven days unread, then seven days after it is first read.
            </Text>
          </View>
          <View style={wide && styles.broad}>
            <Week />
          </View>
        </View>

        <View style={[inner, styles.section, wide && styles.pair]}>
          <View style={[styles.check, wide && styles.checkWide]}>
            <Text role="heading" aria-level={2} style={styles.checkTitle}>
              Check who it is
            </Text>
            <Text style={styles.copy}>
              Before the first message, you both compare the same row of emoji and numbers.
            </Text>
            <View
              role="img"
              aria-label="Example: your screen and Juniper’s screen show the same seven emoji"
            >
              <View aria-hidden style={styles.screens}>
                <Emoji title="Your screen" />
                <Emoji title="Juniper’s screen" />
              </View>
            </View>
          </View>
          <View style={wide && shared.flex}>
            {facts.map((fact, index) => (
              <View key={fact.title} style={[styles.fact, index > 0 && styles.ruled]}>
                <Text role="heading" aria-level={2} style={styles.factTitle}>
                  {fact.title}
                </Text>
                <Text style={styles.about}>{fact.body}</Text>
              </View>
            ))}
          </View>
        </View>

        <View style={[inner, styles.section]}>
          <Text role="heading" aria-level={2} style={heading}>
            Start in four steps
          </Text>
          <View role="list" style={[styles.steps, wide && styles.stepsWide]}>
            {steps.map((step, index) => (
              <View key={step} role="listitem" style={[styles.step, wide && styles.stepWide]}>
                <Text style={styles.number}>{index + 1}</Text>
                <Text style={[styles.stepText, !wide && shared.flex]}>{step}</Text>
              </View>
            ))}
          </View>
        </View>

        <View style={styles.limits}>
          <View style={[inner, styles.limitsInner, wide && styles.limitsWide]}>
            <Text
              role="heading"
              aria-level={2}
              style={[heading, styles.warned, wide && styles.narrow]}
            >
              Before you start
            </Text>
            <View role="list" style={[styles.limitList, wide && styles.broad]}>
              {limits.map((limit) => (
                <View key={limit} role="listitem" style={[shared.row, styles.limit]}>
                  <Icon name="alert-circle-outline" size={21} color={colors.warnInk} />
                  <Text style={[styles.copy, styles.warned, shared.flex]}>{limit}</Text>
                </View>
              ))}
            </View>
          </View>
        </View>

        <View style={[inner, styles.end]}>
          <Text role="heading" aria-level={2} style={heading}>
            Say something temporary.
          </Text>
          <Button onPress={signUp}>Sign up</Button>
        </View>
      </View>

      <View role="contentinfo" style={styles.footer}>
        <View style={[inner, styles.links]}>
          <Link to={source}>Source code</Link>
          <Link to={source + '/blob/main/SECURITY.md'}>Security policy</Link>
          <Link to={source + '/blob/main/docs/privacy.md'}>Privacy notes</Link>
        </View>
      </View>
    </ScrollView>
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

/** Names an element for the motion rules in web.css. */
const motion = (data: Record<string, string>) => ({ dataSet: data }) as object;

/**
 * A drawn conversation between two invented people: the oldest message has reached its deadline.
 * One picture to a screen reader.
 */
function Preview() {
  return (
    <View
      role="img"
      aria-label="Example chat between two invented people, Juniper and you. One message was read seven days ago and is gone. The others have two and seven days left."
      style={styles.preview}
    >
      <View aria-hidden>
        <View style={[shared.row, styles.person]}>
          <View style={styles.initial}>
            <Text style={styles.initialText}>J</Text>
          </View>
          <View style={shared.flex}>
            <Text style={shared.title}>juniper_test</Text>
            <Text style={shared.sub}>You verified each other</Text>
          </View>
        </View>
        <View style={styles.message} {...motion({ arrive: '1' })}>
          <View style={styles.gone}>
            <View style={[styles.bubble, styles.theirs, styles.fading]} {...motion({ fade: '' })}>
              <Text style={styles.copy}>What time is dinner tonight?</Text>
            </View>
          </View>
          <Text style={shared.sub}>Read 7 days ago. Gone.</Text>
        </View>
        <View style={styles.message} {...motion({ arrive: '2' })}>
          <View style={[styles.bubble, styles.theirs]}>
            <Text style={styles.copy}>That soup was so good. Can I get the recipe?</Text>
          </View>
          <Text style={shared.sub}>2 days left</Text>
        </View>
        <View style={[styles.message, styles.reply]} {...motion({ arrive: '3' })}>
          <View style={[styles.bubble, styles.mine]}>
            <Text style={[styles.copy, styles.mineText]}>
              Finally found it! Roast the squash first, then add the sage.
            </Text>
          </View>
          <Text style={shared.sub}>Read, 7 days left</Text>
        </View>
      </View>
    </View>
  );
}

/** The seven days after the first read. */
function Week() {
  return (
    <View
      role="img"
      aria-label="Seven days count down from the first read, then the message is gone"
    >
      <View aria-hidden style={styles.week}>
        <View style={styles.days}>
          {[7, 6, 5, 4, 3, 2, 1].map((day) => (
            <View key={day} style={styles.day}>
              <Text style={styles.dayText}>{day}</Text>
            </View>
          ))}
          <View style={[styles.day, styles.over]}>
            <Text style={styles.overText}>Gone</Text>
          </View>
        </View>
        <View style={[shared.row, styles.ends]}>
          <Text style={shared.sub}>First read</Text>
          <Text style={shared.sub}>Seven days later</Text>
        </View>
      </View>
    </View>
  );
}

function Emoji({ title }: { title: string }) {
  return (
    <View style={styles.screen}>
      <Text style={styles.screenTitle}>{title}</Text>
      <View style={styles.emoji}>
        {['🐘', '🎈', '🌵', '⚓', '🎸', '🍄', '🚀'].map((symbol) => (
          <View key={symbol} style={styles.tile}>
            <Text style={styles.symbol}>{symbol}</Text>
          </View>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: colors.canvas },
  content: { flexGrow: 1 },
  inner: { width: '100%', maxWidth: 1144, alignSelf: 'center', paddingHorizontal: 18 },
  innerWide: { paddingHorizontal: 32 },
  hero: { backgroundColor: colors.hero },
  bar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingVertical: 16,
  },
  brand: { gap: 9 },
  name: { fontSize: 21, fontWeight: '800', color: colors.heroInk, letterSpacing: -0.4 },
  nameSmall: { fontSize: 18 },
  actionsSmall: { gap: 6 },
  actions: { flexWrap: 'wrap', gap: 10 },
  opening: { gap: 30, paddingTop: 20 },
  openingWide: { flexDirection: 'row', alignItems: 'flex-end', gap: 52, paddingTop: 40 },
  pitch: { gap: 22 },
  pitchWide: { flex: 1, minWidth: 0, paddingBottom: 68 },
  headline: {
    fontSize: 54,
    lineHeight: 54,
    fontWeight: '800',
    color: colors.heroInk,
    letterSpacing: -2.4,
  },
  headlineSmall: { fontSize: 46, lineHeight: 47, letterSpacing: -2 },
  headlineMedium: { fontSize: 64, lineHeight: 63, letterSpacing: -3 },
  headlineWide: { fontSize: 82, lineHeight: 80, letterSpacing: -4 },
  lead: { fontSize: 19, lineHeight: 28, color: colors.heroInk, maxWidth: 480 },
  fine: { fontSize: 15, lineHeight: 21, color: colors.heroInk },
  preview: {
    backgroundColor: colors.surface,
    borderTopLeftRadius: 26,
    borderTopRightRadius: 26,
    paddingHorizontal: 22,
    paddingTop: 20,
    paddingBottom: 26,
  },
  person: { gap: 12, paddingBottom: 14, borderBottomWidth: 1, borderColor: colors.line },
  initial: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.soft,
  },
  initialText: { fontSize: 18, fontWeight: '800', color: colors.accent },
  message: { alignSelf: 'flex-start', maxWidth: '82%', marginTop: 14, gap: 4 },
  reply: { alignSelf: 'flex-end', alignItems: 'flex-end' },
  bubble: { paddingHorizontal: 16, paddingVertical: 11, borderRadius: 20 },
  theirs: { backgroundColor: colors.tint, borderBottomLeftRadius: 5 },
  mine: { backgroundColor: colors.main, borderBottomRightRadius: 5 },
  mineText: { color: colors.onMain },
  gone: {
    borderWidth: 2,
    borderStyle: 'dashed',
    borderColor: colors.field,
    borderRadius: 20,
    borderBottomLeftRadius: 5,
  },
  fading: { margin: -2, opacity: 0 },
  section: { paddingTop: 72, gap: 26 },
  split: { flexDirection: 'row', alignItems: 'center', gap: 56 },
  pair: { flexDirection: 'row', gap: 28 },
  narrow: { flex: 1, minWidth: 0 },
  broad: { flex: 1.6, minWidth: 0 },
  words: { gap: 14 },
  heading: {
    fontSize: 33,
    lineHeight: 36,
    fontWeight: '800',
    color: colors.ink,
    letterSpacing: -1.1,
  },
  headingWide: { fontSize: 42, lineHeight: 45, letterSpacing: -1.6 },
  about: { fontSize: 16, lineHeight: 24, color: colors.muted },
  copy: { fontSize: 16, lineHeight: 23, color: colors.ink },
  week: { gap: 10 },
  days: { flexDirection: 'row', gap: 6 },
  day: {
    flex: 1,
    minWidth: 0,
    height: 128,
    borderRadius: 12,
    justifyContent: 'flex-end',
    alignItems: 'center',
    paddingBottom: 9,
    backgroundColor: colors.main,
  },
  dayText: { fontSize: 18, fontWeight: '800', color: colors.onMain },
  over: {
    flex: 1.5,
    backgroundColor: 'transparent',
    borderWidth: 2,
    borderStyle: 'dashed',
    borderColor: colors.field,
  },
  overText: { fontSize: 13, lineHeight: 20, fontWeight: '800', color: colors.ink },
  ends: { justifyContent: 'space-between', flexWrap: 'wrap' },
  check: { backgroundColor: colors.soft, borderRadius: 26, padding: 22, gap: 10 },
  checkWide: { flex: 1.25, minWidth: 0, padding: 34 },
  checkTitle: {
    fontSize: 28,
    lineHeight: 33,
    fontWeight: '800',
    color: colors.ink,
    letterSpacing: -1,
  },
  screens: { gap: 18, paddingTop: 12 },
  screen: { gap: 8 },
  screenTitle: { fontSize: 14, fontWeight: '700', color: colors.ink },
  emoji: { flexDirection: 'row', gap: 6 },
  tile: {
    flex: 1,
    minWidth: 0,
    maxWidth: 62,
    aspectRatio: 1,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surface,
  },
  symbol: { fontSize: 22, color: colors.ink },
  fact: { paddingVertical: 16, gap: 3 },
  ruled: { borderTopWidth: 1, borderColor: colors.line },
  factTitle: {
    fontSize: 20,
    lineHeight: 26,
    fontWeight: '700',
    color: colors.ink,
    letterSpacing: -0.5,
  },
  steps: { gap: 14 },
  stepsWide: { flexDirection: 'row', gap: 26 },
  step: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 16,
    paddingTop: 12,
    borderTopWidth: 3,
    borderColor: colors.main,
  },
  stepWide: { flex: 1, minWidth: 0, flexDirection: 'column', gap: 6 },
  number: { fontSize: 32, lineHeight: 38, fontWeight: '800', color: colors.accent },
  stepText: { fontSize: 17, lineHeight: 24, fontWeight: '600', color: colors.ink },
  limits: { marginTop: 80, backgroundColor: colors.warnBack },
  limitsInner: { paddingVertical: 40, gap: 24 },
  limitsWide: { flexDirection: 'row', gap: 56, paddingVertical: 54 },
  warned: { color: colors.warnInk },
  limitList: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 30, rowGap: 16 },
  limit: { gap: 11, alignItems: 'flex-start', flexGrow: 1, flexShrink: 1, flexBasis: 260 },
  end: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 22,
    paddingTop: 60,
    paddingBottom: 48,
  },
  footer: { borderTopWidth: 1, borderColor: colors.line },
  links: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 22, paddingVertical: 12 },
  link: { minHeight: 44, justifyContent: 'center' },
  linkText: { color: colors.accent, fontWeight: '600', textDecorationLine: 'underline' },
});
