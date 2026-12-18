import {
  usernamePattern,
  type Enrollment,
  type EnrollRequest,
  type InstallationSummary,
  type SignInGrant,
} from '@cryptochat/contracts/live';
import { useState } from 'react';
import { Linking, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Button, colors, Icon, shared } from '../components/ui';
import { TextField } from '../platform/TextField';
import { ApiFailure, type Api } from './api';
import { hosted } from './deployment';
import { uuidv4 } from './uuid';

type Step =
  | { kind: 'email' }
  | { kind: 'code' }
  | { kind: 'username'; grant: SignInGrant }
  | { kind: 'replace'; grant: SignInGrant; installation: InstallationSummary }
  | { kind: 'enrolling'; grant: SignInGrant; attempt: EnrollRequest };

type Props = {
  api: Api;
  mailPage: string;
  notice: string | null;
  onEnrolled: (enrollment: Enrollment) => Promise<void>;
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
      return 'That code is not right or has expired. Request a new one.';
    case 'grant_expired':
      return 'Sign-in took too long. Start again with a new code.';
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

export function SignIn({ api, mailPage, notice, onEnrolled }: Props) {
  const [step, setStep] = useState<Step>({ kind: 'email' });
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [username, setUsername] = useState('');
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
      await onEnrolled(enrollment);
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
      await api.requestCode(address);
      setNote(null);
      setCode('');
      setStep({ kind: 'code' });
    });

  const verify = () =>
    act(async () => {
      const grant = await api.verifyCode(email.trim(), code.trim());
      if (!grant.account) {
        setStep({ kind: 'username', grant });
        return;
      }
      await enroll(grant, { grant: grant.grant, requestId: uuidv4(), kind: 'browser' });
    });

  const chooseUsername = (grant: SignInGrant) =>
    act(async () => {
      const name = username.trim().toLowerCase();
      if (!usernamePattern.test(name)) {
        setError(explain(new ApiFailure(400, 'username_invalid', '')));
        return;
      }
      await api.createAccount(grant.grant, name);
      await enroll(
        { ...grant, account: { username: name } },
        { grant: grant.grant, requestId: uuidv4(), kind: 'browser' },
      );
    });

  const replace = (grant: SignInGrant, installation: InstallationSummary) =>
    act(() =>
      enroll(grant, {
        grant: grant.grant,
        requestId: uuidv4(),
        kind: 'browser',
        replace: {
          installationId: installation.installationId,
          generation: installation.generation,
          acknowledgeReset: true,
        },
      }),
    );

  const restart = (message: string | null) => {
    setStep({ kind: 'email' });
    setCode('');
    setUnanswered(null);
    setError(null);
    setNote(message);
  };

  return (
    <ScrollView style={styles.page} contentContainerStyle={styles.center}>
      <View style={styles.card}>
        <View style={[shared.row, styles.brand]}>
          <Icon name="chatbubble-ellipses" size={28} color={colors.accent} />
          <Text role="heading" aria-level={1} style={styles.title}>
            CryptoChat
          </Text>
        </View>
        {note && (
          <Text accessibilityLiveRegion="polite" style={styles.note}>
            {note}
          </Text>
        )}

        {step.kind === 'email' && (
          <>
            <Text style={shared.sub}>Sign in or create an account with an emailed code.</Text>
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
          </>
        )}

        {step.kind === 'code' && (
          <>
            {hosted ? (
              <Text style={shared.sub}>
                If this address may sign in, a code is on its way to its inbox. It works for 10
                minutes.
              </Text>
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
              label="Sign-in code"
              value={code}
              onChange={setCode}
              placeholder={hosted ? 'Code from the email' : 'Code from the mail page'}
              onSubmit={verify}
              keyboard="number-pad"
            />
            <Button onPress={verify} disabled={busy}>
              Sign in
            </Button>
            <Button quiet onPress={() => restart(null)}>
              Use another email address
            </Button>
          </>
        )}

        {step.kind === 'username' && (
          <>
            <Text style={shared.sub}>
              Pick a username. People find you only by typing it exactly. It is public, so do not
              use your real name.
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
              Your account is active on {describeInstallation(step.installation)}. Each account
              works in one place at a time.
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
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  onSubmit: () => void;
  keyboard?: 'email-address' | 'number-pad';
}) {
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <TextField
        accessibilityLabel={label}
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        placeholderTextColor={colors.subtle}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType={keyboard}
        onSubmitEditing={onSubmit}
        style={styles.input}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: colors.canvas },
  center: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: 18 },
  card: {
    width: '100%',
    maxWidth: 420,
    backgroundColor: colors.white,
    borderRadius: 23,
    padding: 24,
    gap: 14,
    boxShadow: '0 12px 48px rgba(25,45,40,0.10)',
  },
  brand: { gap: 10 },
  title: { fontSize: 26, fontWeight: '700', color: colors.ink, letterSpacing: -0.6 },
  note: {
    fontSize: 14,
    lineHeight: 20,
    color: colors.ink,
    backgroundColor: colors.mint,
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
    borderColor: '#D6E2DE',
    paddingHorizontal: 12,
    fontSize: 16,
    color: colors.ink,
  },
  link: { alignSelf: 'flex-start', minHeight: 28, justifyContent: 'center' },
  linkText: { color: colors.accent, fontWeight: '600', textDecorationLine: 'underline' },
  error: { color: colors.warning, fontSize: 14, lineHeight: 20 },
});
