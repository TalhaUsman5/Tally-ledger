import { Lock, Mail } from 'lucide-react-native';
import { useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Logo } from '@/features/logo';
import { ApiError } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { API_URL } from '@/lib/config';
import { colors, font, radius, space } from '@/lib/theme';
import { bareInput, Button, fieldFrame, Notice, Text, useFieldFocus } from '@/ui';

const DEMO = ['adire-atelier@tally.demo', 'mama-put-kitchen@tally.demo', 'ikeja-gadget-hub@tally.demo'];
const DEMO_PASSWORD = 'tally-demo-2026';

export default function SignIn() {
  const { signIn, notice } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const emailFocus = useFieldFocus();
  const passwordFocus = useFieldFocus();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e = email, p = password) {
    setBusy(true);
    setError(null);
    try {
      await signIn(e, p);
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.code === 'rate_limited'
            ? `Too many attempts. Try again in ${Math.ceil(Number(err.details?.retryAfterSeconds ?? 60) / 60)} min.`
            : err.isNetwork
              ? `Can’t reach the server at ${API_URL}. Is the API running and on the same Wi-Fi?`
              : err.message
          : 'Something went wrong. Please try again.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.canvas }}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <Logo />
          <View style={{ gap: space.sm, marginTop: space.xxl }}>
            <Text variant="title" accessibilityRole="header">
              Every sale,{'\n'}accounted for.
            </Text>
            <Text variant="body" color={colors.muted}>
              Sign in to see what you’ve earned, when it lands, and where every naira went.
            </Text>
          </View>

          <View style={{ gap: space.md, marginTop: space.xxl }}>
            {notice && <Notice tone="warning">{notice}</Notice>}
            <Field icon={Mail} focused={emailFocus.focused}>
              <TextInput
                {...emailFocus.focusProps}
                value={email}
                onChangeText={setEmail}
                placeholder="Email"
                placeholderTextColor={colors.subtle}
                autoCapitalize="none"
                autoComplete="email"
                keyboardType="email-address"
                textContentType="username"
                accessibilityLabel="Email"
                style={[styles.input, bareInput]}
              />
            </Field>
            <Field icon={Lock} focused={passwordFocus.focused}>
              <TextInput
                {...passwordFocus.focusProps}
                value={password}
                onChangeText={setPassword}
                placeholder="Password"
                placeholderTextColor={colors.subtle}
                secureTextEntry
                autoComplete="current-password"
                textContentType="password"
                accessibilityLabel="Password"
                returnKeyType="go"
                onSubmitEditing={() => submit()}
                style={[styles.input, bareInput]}
              />
            </Field>
            {error && <Notice tone="critical">{error}</Notice>}
            <Button title="Sign in" onPress={() => submit()} loading={busy} disabled={!email || !password} />
          </View>

          <View style={styles.demo}>
            <Text variant="tiny" color={colors.brand800} style={{ letterSpacing: 0.6 }}>
              DEMO ACCOUNTS
            </Text>
            {DEMO.map((d) => (
              <Pressable
                key={d}
                onPress={() => {
                  setEmail(d);
                  setPassword(DEMO_PASSWORD);
                  void submit(d, DEMO_PASSWORD);
                }}
                accessibilityRole="button"
                accessibilityLabel={`Sign in as ${d}`}
                style={({ pressed }) => [styles.demoRow, pressed && { opacity: 0.6 }]}
              >
                <Text variant="label">{d}</Text>
              </Pressable>
            ))}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

function Field({ icon: Icon, focused, children }: { icon: typeof Mail; focused: boolean; children: React.ReactNode }) {
  return (
    <View style={[styles.field, fieldFrame(focused)]}>
      <Icon size={18} color={colors.subtle} />
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  content: { padding: space.xl, paddingTop: space.xxl, flexGrow: 1 },
  field: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    backgroundColor: colors.white,
    borderRadius: radius.md,
    minHeight: 54,
  },
  input: { flex: 1, fontFamily: font.medium, fontSize: 16, color: colors.ink, paddingVertical: space.md },
  demo: { marginTop: space.xxl, padding: space.lg, borderRadius: radius.lg, borderWidth: 1, borderStyle: 'dashed', borderColor: colors.brand300, gap: 2 },
  demoRow: { minHeight: 44, justifyContent: 'center' },
});
