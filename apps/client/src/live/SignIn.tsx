import {
  usernamePattern,
  type CodePurpose,
  type Enrollment,
  type EnrollRequest,
  type InstallationSummary,
  type SignInGrant,
} from '@cryptochat/contracts/live';
import { useRef, useState, type PropsWithChildren } from 'react';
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
import { TextField } from '../platform/TextField';
import { ApiFailure, type Api } from './api';
import { hosted } from './deployment';
import { uuidv4 } from './uuid';
import { passphraseProblem } from './vault';

type Step =
  | { kind: 'email' }
  /** `limited`: no new code was sent, but the last email can have a backup code. */
  | { kind: 'code'; limited: boolean }
  | { kind: 'username'; grant: SignInGrant }
  | { kind: 'replace'; grant: SignInGrant; installation: InstallationSummary }
  /** Choose the passphrase, then set up this browser, replacing `replaces` if there is one. */
  | { kind: 'protect'; grant: SignInGrant; replaces: InstallationSummary | null }
  | { kind: 'enrolling'; grant: SignInGrant; attempt: EnrollRequest };

type Props = {
  api: Api;
  mailPage: string;
  notice: string | null;
  /** Words the screens and the mail. The code decides whether an account is created. */
  purpose: CodePurpose;
  onPurpose: (purpose: CodePurpose) => void;
  /** Back to the landing page. */
  onBack: () => void;
  onEnrolled: (enrollment: Enrollment, passphrase: string) => Promise<void>;
};

const kinds = { browser: 'browser', iphone: 'iPhone' } as const;

export function describeInstallation(installation: InstallationSummary) {
  const date = new Date(installation.enrolledAt * 1000).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  return `the ${kinds[installation.kind]} set up on ${date} (setup ${installation.generation})`;
}

function explain(error: unknown) {
  if (!(error instanceof ApiFailure)) return 'Something went wrong. Try again.';
  switch (error.code) {
    case 'network':
    case 'server':
      return hosted
        ? 'The service did not answer. Try again in a moment.'
        : 'The local service did not answer. Check that it is running, then try again.';
    case 'code_invalid':
      return 'That code is not right or has expired. Request a new one. If the latest email has a backup code, you can enter that.';
    case 'grant_expired':
      return 'This sign-in has ended. Start again with a new code.';
    case 'username_invalid':
      return 'Use 3 to 20 lowercase letters, digits or underscores, starting with a letter.';
    case 'username_taken':
      return 'That username is taken. Pick another.';
    case 'rate_limited':
      return 'Too many attempts. Wait a moment, then try again.';
    default:
      return 'That did not work. Try again.';
  }
}

export function SignIn({ api, mailPage, notice, purpose, onPurpose, onBack, onEnrolled }: Props) {
  const signingUp = purpose === 'sign-up';
  const [step, setStep] = useState<Step>({ kind: 'email' });
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [username, setUsername] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [repeated, setRepeated] = useState('');
  /** The accepted passphrase, until this browser is set up. */
  const chosen = useRef('');
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(notice);
  const [busy, setBusy] = useState(false);
  // The attempt that lost its reply. Retrying reuses its request ID.
  const [unanswered, setUnanswered] = useState<{
    grant: SignInGrant;
    attempt: EnrollRequest;
  } | null>(null);

  async function act(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (failure) {
      setError(explain(failure));
    } finally {
      setBusy(false);
    }
  }

  async function enroll(grant: SignInGrant, attempt: EnrollRequest) {
    setStep({ kind: 'enrolling', grant, attempt });
    try {
      const enrollment = await api.enroll(attempt);
      setUnanswered(null);
      await onEnrolled(enrollment, chosen.current);
      chosen.current = '';
    } catch (failure) {
      if (!(failure instanceof ApiFailure)) throw failure;
      if (failure.code === 'installation_active' && failure.installation) {
        setUnanswered(null);
        setStep({ kind: 'replace', grant, installation: failure.installation });
        return;
      }
      if (failure.code === 'replacement_stale') {
        // Another setup happened meanwhile. Ask again about the current one.
        await enroll(grant, { grant: grant.grant, requestId: uuidv4(), kind: 'browser' });
        return;
      }
      if (failure.transient) {
        setUnanswered({ grant, attempt });
        setStep({ kind: 'enrolling', grant, attempt });
        throw failure;
      }
      setStep({ kind: 'email' });
      throw failure;
    }
  }

  const requestCode = () =>
    act(async () => {
      const address = email.trim();
      if (!address.includes('@')) {
        setError('Enter an email address.');
        return;
      }
      let limited = false;
      try {
        await api.requestCode(address, purpose);
      } catch (failure) {
        // Someone else may have used up the codes of this address.
        limited = failure instanceof ApiFailure && failure.code === 'rate_limited';
        if (!limited) throw failure;
      }
      setNote(null);
      setCode('');
      setStep({ kind: 'code', limited });
    });

  const verify = () =>
    act(async () => {
      const grant = await api.verifyCode(email.trim(), code.trim());
      if (!grant.account) {
        setStep({ kind: 'username', grant });
        return;
      }
      setStep(
        grant.installation
          ? { kind: 'replace', grant, installation: grant.installation }
          : { kind: 'protect', grant, replaces: null },
      );
    });

  const chooseUsername = (grant: SignInGrant) =>
    act(async () => {
      const name = username.trim().toLowerCase();
      if (!usernamePattern.test(name)) {
        setError(explain(new ApiFailure(400, 'username_invalid', '')));
        return;
      }
      await api.createAccount(grant.grant, name);
      setStep({
        kind: 'protect',
        grant: { ...grant, account: { username: name } },
        replaces: null,
      });
    });

  const setUp = (grant: SignInGrant, replaces: InstallationSummary | null) =>
    enroll(grant, {
      grant: grant.grant,
      requestId: uuidv4(),
      kind: 'browser',
      ...(replaces && {
        replace: {
          installationId: replaces.installationId,
          generation: replaces.generation,
          acknowledgeReset: true as const,
        },
      }),
    });

  const protect = (grant: SignInGrant, replaces: InstallationSummary | null) =>
    act(async () => {
      const problem = passphraseProblem(passphrase, grant.account?.username);
      if (problem || passphrase !== repeated) {
        setError(problem ?? 'The two passphrases are different.');
        return;
      }
      chosen.current = passphrase;
      setPassphrase('');
      setRepeated('');
      await setUp(grant, replaces);
    });

  const replace = (grant: SignInGrant, installation: InstallationSummary) =>
    act(async () => {
      // Another setup won the race after the passphrase was chosen: it still holds.
      if (chosen.current) await setUp(grant, installation);
      else setStep({ kind: 'protect', grant, replaces: installation });
    });

  const restart = (message: string | null) => {
    setStep({ kind: 'email' });
    setCode('');
    setPassphrase('');
    setRepeated('');
    chosen.current = '';
    setUnanswered(null);
    setError(null);
    setNote(message);
  };

  return (
    <Entrance title="CryptoChat" line="Chats that don’t stick around.">
      {note && (
        <Text accessibilityLiveRegion="polite" style={styles.note}>
          {note}
        </Text>
      )}

      {step.kind === 'email' && (
        <>
          <Text role="heading" aria-level={2} style={shared.title}>
            {signingUp ? 'Create your account' : 'Welcome back'}
          </Text>
          <Text style={shared.sub}>
            {signingUp
              ? 'Enter your email address and we send you a sign-up code. Next, you pick a username and a passphrase.'
              : 'Enter your email address and we send you a sign-in code.'}
          </Text>
          <Field
            label="Email address"
            value={email}
            onChange={setEmail}
            placeholder="someone@example.invalid"
            onSubmit={requestCode}
            keyboard="email-address"
          />
          <Button onPress={requestCode} disabled={busy}>
            Send code
          </Button>
          <Button quiet onPress={() => onPurpose(signingUp ? 'sign-in' : 'sign-up')}>
            {signingUp ? 'I already have an account' : 'I am new here'}
          </Button>
          <Button quiet onPress={onBack}>
            Back
          </Button>
        </>
      )}

      {step.kind === 'code' && (
        <>
          <Text role="heading" aria-level={2} style={shared.title}>
            Enter your code
          </Text>
          {step.limited && (
            <Text accessibilityLiveRegion="polite" style={shared.sub}>
              No new code was sent, because too many were requested. If the latest CryptoChat email
              has a long backup code, enter that. Otherwise try again later.
            </Text>
          )}
          {hosted ? (
            !step.limited && (
              <Text style={shared.sub}>
                {signingUp
                  ? 'If this address may sign up, an email is on its way to its inbox. Check spam too. The code in it works for 10 minutes.'
                  : 'If this address may sign in, a code is on its way to its inbox. Check spam too. It works for 10 minutes.'}
              </Text>
            )
          ) : (
            <>
              <Text style={shared.sub}>
                This local build delivers codes to the development mail page, not to a real inbox.
              </Text>
              <Pressable
                accessibilityRole="link"
                onPress={() => void Linking.openURL(mailPage)}
                style={styles.link}
              >
                <Text style={styles.linkText}>Open the development mail page</Text>
              </Pressable>
            </>
          )}
          <Field
            label={signingUp ? 'Sign-up code' : 'Sign-in code'}
            value={code}
            onChange={setCode}
            placeholder={hosted ? 'Code from the email' : 'Code from the mail page'}
            onSubmit={verify}
            keyboard="number-pad"
          />
          <Button onPress={verify} disabled={busy}>
            {signingUp ? 'Continue' : 'Sign in'}
          </Button>
          <Button quiet onPress={() => restart(null)}>
            Use another email address
          </Button>
        </>
      )}

      {step.kind === 'username' && (
        <>
          <Text role="heading" aria-level={2} style={shared.title}>
            Choose a username
          </Text>
          <Text style={shared.sub}>
            Pick a username. People find you only by typing it exactly. It is public, so do not use
            your real name.
          </Text>
          <Field
            label="Username"
            value={username}
            onChange={setUsername}
            placeholder="lowercase_name"
            onSubmit={() => chooseUsername(step.grant)}
          />
          <Button onPress={() => chooseUsername(step.grant)} disabled={busy}>
            Create account
          </Button>
        </>
      )}

      {step.kind === 'replace' && (
        <>
          <Text role="heading" aria-level={2} style={shared.title}>
            Replace your other installation?
          </Text>
          <Text style={styles.copy}>
            Your account is active on {describeInstallation(step.installation)}. Each account works
            in one place at a time.
          </Text>
          <Text style={styles.copy}>If you continue here:</Text>
          <Text style={styles.copy}>• The other installation stops working right away.</Text>
          <Text style={styles.copy}>• Message history does not move to this browser.</Text>
          <Text style={styles.copy}>• Every contact has to verify you again.</Text>
          <Button
            onPress={() => replace(step.grant, step.installation)}
            disabled={busy}
            label={`Replace ${describeInstallation(step.installation)}`}
          >
            Replace the other installation
          </Button>
          <Button
            quiet
            onPress={() => restart('Nothing changed. Your other installation still works.')}
          >
            Cancel
          </Button>
        </>
      )}

      {step.kind === 'protect' && (
        <>
          <Text role="heading" aria-level={2} style={shared.title}>
            Protect this browser
          </Text>
          <Text style={styles.copy}>
            Choose a passphrase that encrypts the messages and keys stored here. You enter it each
            time you open CryptoChat.
          </Text>
          <Text style={styles.copy}>
            It never leaves this browser and nobody can reset it. If you forget it, you start over
            here without your messages and your contacts verify you again.
          </Text>
          <Field
            label="New passphrase"
            value={passphrase}
            onChange={setPassphrase}
            placeholder="At least 12 characters"
            secret="new-password"
          />
          <Field
            label="Repeat the passphrase"
            value={repeated}
            onChange={setRepeated}
            placeholder="The same again"
            onSubmit={() => protect(step.grant, step.replaces)}
            secret="new-password"
          />
          <Button onPress={() => protect(step.grant, step.replaces)} disabled={busy}>
            Continue
          </Button>
          <Button quiet onPress={() => restart(null)}>
            Cancel
          </Button>
        </>
      )}

      {step.kind === 'enrolling' && (
        <>
          <Text style={shared.sub}>Setting up this browser…</Text>
          {unanswered && (
            <Button
              onPress={() => act(() => enroll(unanswered.grant, unanswered.attempt))}
              disabled={busy}
            >
              Try again
            </Button>
          )}
          {unanswered && (
            <Button quiet onPress={() => restart(null)}>
              Start over
            </Button>
          )}
        </>
      )}

      {error && (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      )}
    </Entrance>
  );
}

/** Asks for the passphrase before anything stored in this browser is read. */
export function Unlock({
  unlock,
  forget,
}: {
  unlock: (passphrase: string) => Promise<boolean>;
  forget: () => Promise<void>;
}) {
  const [passphrase, setPassphrase] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [forgetting, setForgetting] = useState(false);
  const act = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch {
      setError('This browser’s storage could not be read. Reload and try again.');
    } finally {
      setBusy(false);
    }
  };
  const submit = () =>
    act(async () => {
      if (await unlock(passphrase)) return;
      setPassphrase('');
      setError('That passphrase is not right.');
    });
  return (
    <Entrance title="CryptoChat is locked" locked line="Locked until you’re back.">
      <Text style={shared.sub}>
        Messages and keys in this browser are encrypted with your passphrase.
      </Text>
      <Field
        label="Passphrase"
        value={passphrase}
        onChange={setPassphrase}
        placeholder="Your passphrase"
        onSubmit={submit}
        secret="current-password"
      />
      <Button onPress={submit} disabled={busy}>
        Unlock
      </Button>
      {!forgetting ? (
        <Button quiet onPress={() => setForgetting(true)}>
          Forgot the passphrase?
        </Button>
      ) : (
        <>
          <Text style={styles.copy}>
            Nobody can recover it. You can remove the messages and keys stored here and sign in
            again. Your contacts then verify you again. This cannot be undone.
          </Text>
          <Button onPress={() => act(forget)} disabled={busy}>
            Remove them and start over
          </Button>
          <Button quiet onPress={() => setForgetting(false)}>
            Keep them
          </Button>
        </>
      )}
      {error && (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      )}
    </Entrance>
  );
}

/** The frame around every screen before the messenger: the name beside or above the form. */
function Entrance({
  title,
  line,
  locked = false,
  children,
}: { title: string; line: string; locked?: boolean } & PropsWithChildren) {
  const { width, height, fontScale } = useWindowDimensions();
  const wide = width / fontScale >= 860;
  // A short window keeps the form in reach.
  const brief = !wide && height < 560;
  return (
    <ScrollView
      role="main"
      style={styles.page}
      contentContainerStyle={[styles.frame, wide && styles.frameWide]}
    >
      <View style={[styles.side, wide && styles.sideWide, brief && styles.sideBrief]}>
        <View style={[shared.row, styles.brand]}>
          <Icon
            name={locked ? 'lock-closed' : 'chatbubble-ellipses'}
            size={26}
            color={colors.heroInk}
          />
          <Text role="heading" aria-level={1} style={[styles.title, shared.flex]}>
            {title}
          </Text>
          <ThemeTool color={colors.heroInk} hover={colors.scrim} />
        </View>
        {!brief && <Text style={[styles.line, wide && styles.lineWide]}>{line}</Text>}
        {wide && <View />}
      </View>
      <View style={wide && styles.formSide}>
        <View style={[styles.form, wide && styles.formWide]}>{children}</View>
      </View>
    </ScrollView>
  );
}

function Field({
  label,
  value,
  onChange,
  placeholder,
  onSubmit,
  keyboard,
  secret,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  onSubmit?: () => void;
  keyboard?: 'email-address' | 'number-pad';
  /** Hides the text and tells a password manager what it is. */
  secret?: 'new-password' | 'current-password';
}) {
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <TextField
        accessibilityLabel={label}
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        placeholderTextColor={colors.muted}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType={keyboard}
        secureTextEntry={!!secret}
        autoComplete={secret}
        onSubmitEditing={onSubmit}
        style={styles.input}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: colors.canvas },
  frame: { flexGrow: 1 },
  frameWide: { flexDirection: 'row' },
  side: {
    backgroundColor: colors.hero,
    paddingHorizontal: 18,
    paddingTop: 14,
    paddingBottom: 24,
    gap: 18,
  },
  sideWide: { flex: 1, minWidth: 0, justifyContent: 'space-between', padding: 40 },
  sideBrief: { paddingVertical: 8 },
  brand: { gap: 10 },
  title: { fontSize: 21, fontWeight: '800', color: colors.heroInk, letterSpacing: -0.4 },
  line: {
    fontSize: 33,
    lineHeight: 35,
    fontWeight: '800',
    color: colors.heroInk,
    letterSpacing: -1.3,
  },
  lineWide: { fontSize: 56, lineHeight: 57, letterSpacing: -2.5, maxWidth: 460 },
  formSide: { flex: 1, minWidth: 0, justifyContent: 'center' },
  form: { width: '100%', maxWidth: 456, alignSelf: 'center', padding: 18, paddingTop: 26, gap: 14 },
  formWide: { padding: 24 },
  note: {
    fontSize: 14,
    lineHeight: 20,
    color: colors.ink,
    backgroundColor: colors.soft,
    padding: 12,
    borderRadius: 12,
  },
  copy: { fontSize: 15, lineHeight: 22, color: colors.ink },
  field: { gap: 6 },
  label: { fontSize: 14, fontWeight: '600', color: colors.ink },
  input: {
    minHeight: 46,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.field,
    backgroundColor: colors.surface,
    paddingHorizontal: 12,
    fontSize: 16,
    color: colors.ink,
  },
  link: { alignSelf: 'flex-start', minHeight: 28, justifyContent: 'center' },
  linkText: { color: colors.accent, fontWeight: '600', textDecorationLine: 'underline' },
  error: { color: colors.fail, fontSize: 14, lineHeight: 20 },
});
