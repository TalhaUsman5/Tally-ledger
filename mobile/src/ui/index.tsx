import * as Haptics from 'expo-haptics';
import type { LucideIcon } from 'lucide-react-native';
import { router } from 'expo-router';
import { AlertTriangle, CheckCircle2, ChevronLeft, Clock3, X, XCircle } from 'lucide-react-native';
import { type ReactNode, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  Platform,
  Pressable,
  type PressableProps,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text as RNText,
  type TextProps,
  type TextStyle,
  View,
  type ViewStyle,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { colors, font, radius, shadow, space, TOUCH } from '@/lib/theme';

// ---- Text ----------------------------------------------------------------------------

type Variant = 'display' | 'title' | 'heading' | 'body' | 'label' | 'caption' | 'tiny';

const VARIANTS: Record<Variant, TextStyle> = {
  display: { fontFamily: font.extrabold, fontSize: 36, letterSpacing: -0.8, lineHeight: 42 },
  title: { fontFamily: font.extrabold, fontSize: 26, letterSpacing: -0.5, lineHeight: 32 },
  heading: { fontFamily: font.bold, fontSize: 16, lineHeight: 22 },
  body: { fontFamily: font.medium, fontSize: 15, lineHeight: 21 },
  label: { fontFamily: font.semibold, fontSize: 14, lineHeight: 19 },
  caption: { fontFamily: font.medium, fontSize: 13, lineHeight: 18 },
  tiny: { fontFamily: font.semibold, fontSize: 11, lineHeight: 14 },
};

export function Text({
  variant = 'body',
  color = colors.ink,
  tabular,
  style,
  ...props
}: TextProps & { variant?: Variant; color?: string; tabular?: boolean }) {
  return (
    <RNText
      {...props}
      maxFontSizeMultiplier={1.6}
      style={[VARIANTS[variant], { color }, tabular && { fontVariant: ['tabular-nums'] }, style]}
    />
  );
}

// ---- Layout ----------------------------------------------------------------------------

/** A scrolling screen with pull-to-refresh and room for the tab bar. */
export function Screen({
  children,
  refreshing,
  onRefresh,
  edges = ['top'],
  contentStyle,
}: {
  children: ReactNode;
  refreshing?: boolean;
  onRefresh?: () => void;
  edges?: ('top' | 'bottom')[];
  contentStyle?: ViewStyle;
}) {
  return (
    <SafeAreaView style={styles.screen} edges={edges}>
      <ScrollView
        contentContainerStyle={[styles.content, contentStyle]}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          onRefresh ? <RefreshControl refreshing={!!refreshing} onRefresh={onRefresh} tintColor={colors.brand700} colors={[colors.brand700]} /> : undefined
        }
      >
        {children}
      </ScrollView>
    </SafeAreaView>
  );
}

export function Card({ children, style, padded = true }: { children: ReactNode; style?: ViewStyle; padded?: boolean }) {
  return <View style={[styles.card, padded && { padding: space.lg }, style]}>{children}</View>;
}

export function SectionHeader({ title, action }: { title: string; action?: { label: string; onPress(): void } }) {
  return (
    <View style={styles.sectionHeader}>
      <Text variant="heading">{title}</Text>
      {action && (
        <Pressable onPress={action.onPress} hitSlop={12} accessibilityRole="link" style={styles.sectionAction}>
          <Text variant="label" color={colors.brand700}>
            {action.label}
          </Text>
        </Pressable>
      )}
    </View>
  );
}

/** Header for stack screens: back (pushed) or close (modal). */
export function Header({ title, mode = 'back', subtitle }: { title: string; mode?: 'back' | 'close'; subtitle?: string }) {
  const Icon = mode === 'close' ? X : ChevronLeft;
  return (
    <View style={styles.header}>
      <Pressable
        onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}
        accessibilityRole="button"
        accessibilityLabel={mode === 'close' ? 'Close' : 'Back'}
        style={styles.headerButton}
      >
        <Icon size={22} color={colors.ink} />
      </Pressable>
      <View style={{ flex: 1 }}>
        <Text variant="heading" accessibilityRole="header" style={{ fontSize: 18 }}>
          {title}
        </Text>
        {subtitle ? (
          <Text variant="caption" color={colors.muted}>
            {subtitle}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

// ---- Controls -------------------------------------------------------------------------

type ButtonKind = 'primary' | 'secondary' | 'ghost' | 'danger';

export function Button({
  title,
  onPress,
  kind = 'primary',
  loading,
  disabled,
  icon: Icon,
  style,
  accessibilityHint,
}: {
  title: string;
  onPress(): void;
  kind?: ButtonKind;
  loading?: boolean;
  disabled?: boolean;
  icon?: LucideIcon;
  style?: ViewStyle;
  accessibilityHint?: string;
}) {
  const palette = {
    primary: { bg: colors.brand800, fg: colors.white, border: colors.brand800 },
    secondary: { bg: colors.white, fg: colors.brand800, border: colors.brand300 },
    ghost: { bg: 'transparent', fg: colors.brand800, border: 'transparent' },
    danger: { bg: colors.white, fg: colors.criticalInk, border: '#f3c4c4' },
  }[kind];
  const inactive = disabled || loading;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: !!inactive, busy: !!loading }}
      accessibilityHint={accessibilityHint}
      disabled={inactive}
      onPress={() => {
        if (Platform.OS !== 'web') void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        onPress();
      }}
      style={({ pressed }) => [
        styles.button,
        { backgroundColor: palette.bg, borderColor: palette.border, opacity: inactive ? 0.55 : pressed ? 0.85 : 1 },
        style,
      ]}
    >
      {loading ? <ActivityIndicator color={palette.fg} /> : Icon ? <Icon size={18} color={palette.fg} /> : null}
      <Text variant="label" color={palette.fg} style={{ fontFamily: font.bold, fontSize: 15 }}>
        {title}
      </Text>
    </Pressable>
  );
}

export function Chip({ label, selected, onPress }: { label: string; selected?: boolean; onPress(): void }) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ selected: !!selected }}
      onPress={onPress}
      style={[styles.chip, selected ? { backgroundColor: colors.brand800, borderColor: colors.brand800 } : null]}
    >
      <Text variant="label" color={selected ? colors.white : colors.muted} style={{ fontFamily: font.bold }}>
        {label}
      </Text>
    </Pressable>
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange(v: T): void;
  label: string;
}) {
  return (
    <View style={styles.segmented} accessibilityRole="radiogroup" accessibilityLabel={label}>
      {options.map((o) => {
        const active = o.value === value;
        return (
          <Pressable
            key={o.value}
            accessibilityRole="radio"
            accessibilityState={{ selected: active }}
            onPress={() => onChange(o.value)}
            style={[styles.segment, active && { backgroundColor: colors.brand800 }]}
          >
            <Text variant="label" color={active ? colors.white : colors.muted} style={{ fontFamily: font.bold }}>
              {o.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

// ---- Display ---------------------------------------------------------------------------

const TONES = {
  brand: { bg: colors.brand100, fg: colors.brand700 },
  blue: { bg: colors.blueSoft, fg: '#1b64be' },
  orange: { bg: colors.orangeSoft, fg: '#b4501a' },
  red: { bg: '#fdecec', fg: colors.criticalInk },
  gray: { bg: colors.graySoft, fg: colors.muted },
} as const;
export type Tone = keyof typeof TONES;

export function IconBadge({ icon: Icon, tone = 'brand', size = 44 }: { icon: LucideIcon; tone?: Tone; size?: number }) {
  const t = TONES[tone];
  return (
    <View style={[styles.iconBadge, { width: size, height: size, backgroundColor: t.bg }]}>
      <Icon size={size * 0.45} color={t.fg} />
    </View>
  );
}

type StatusTone = 'good' | 'warning' | 'critical' | 'pending' | 'neutral';

/** Status is never color alone: icon + words. */
export function StatusPill({ tone, children }: { tone: StatusTone; children: string }) {
  const map = {
    good: { bg: '#e6f6e9', fg: colors.goodInk, Icon: CheckCircle2 },
    warning: { bg: '#fff5dc', fg: colors.warningInk, Icon: AlertTriangle },
    critical: { bg: '#fdecec', fg: colors.criticalInk, Icon: XCircle },
    pending: { bg: colors.blueSoft, fg: '#1b64be', Icon: Clock3 },
    neutral: { bg: colors.graySoft, fg: colors.muted, Icon: Clock3 },
  }[tone];
  return (
    <View style={[styles.pill, { backgroundColor: map.bg }]}>
      <map.Icon size={12} color={map.fg} />
      <Text variant="tiny" color={map.fg}>
        {children}
      </Text>
    </View>
  );
}

export function Avatar({ name, size = 48 }: { name: string; size?: number }) {
  const initials = name
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('');
  return (
    <View style={[styles.avatar, { width: size, height: size, borderRadius: size / 2 }]} accessibilityElementsHidden>
      <Text variant="label" color={colors.white} style={{ fontFamily: font.extrabold, fontSize: size * 0.36 }}>
        {initials}
      </Text>
    </View>
  );
}

export function Meter({ value, label, light }: { value: number; label: string; light?: boolean }) {
  const pct = Math.round(Math.min(1, Math.max(0, value)) * 100);
  return (
    <View
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: 100, now: pct }}
      style={[styles.meter, { backgroundColor: light ? 'rgba(255,255,255,0.18)' : colors.brand100 }]}
    >
      <View style={[styles.meterFill, { width: `${pct}%`, backgroundColor: light ? colors.white : colors.brand600 }]} />
    </View>
  );
}

export function EmptyState({ icon: Icon, title, body }: { icon: LucideIcon; title: string; body: string }) {
  return (
    <View style={styles.empty}>
      <IconBadge icon={Icon} tone="gray" size={52} />
      <Text variant="heading" style={{ marginTop: space.md }}>
        {title}
      </Text>
      <Text variant="caption" color={colors.muted} style={{ textAlign: 'center', marginTop: 4, maxWidth: 260 }}>
        {body}
      </Text>
    </View>
  );
}

export function ErrorState({ message, onRetry }: { message: string; onRetry(): void }) {
  return (
    <Card style={{ alignItems: 'center', gap: space.md }}>
      <IconBadge icon={AlertTriangle} tone="orange" />
      <Text variant="body" color={colors.muted} style={{ textAlign: 'center' }}>
        {message}
      </Text>
      <Button title="Try again" kind="secondary" onPress={onRetry} />
    </Card>
  );
}

/** Feedback after an action: success or a problem, announced to screen readers. */
export function Notice({ tone, children }: { tone: 'good' | 'critical' | 'warning'; children: string }) {
  const map = {
    good: { bg: '#e6f6e9', fg: colors.goodInk, Icon: CheckCircle2 },
    critical: { bg: '#fdecec', fg: colors.criticalInk, Icon: XCircle },
    warning: { bg: '#fff5dc', fg: colors.warningInk, Icon: AlertTriangle },
  }[tone];
  return (
    <View accessibilityLiveRegion="polite" accessibilityRole="alert" style={[styles.notice, { backgroundColor: map.bg }]}>
      <map.Icon size={18} color={map.fg} />
      <Text variant="caption" color={map.fg} style={{ flex: 1 }}>
        {children}
      </Text>
    </View>
  );
}

export function Skeleton({ height, style }: { height: number; style?: ViewStyle }) {
  const [opacity] = useState(() => new Animated.Value(0.5));
  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: 1, duration: 700, useNativeDriver: Platform.OS !== 'web' }),
        Animated.timing(opacity, { toValue: 0.5, duration: 700, useNativeDriver: Platform.OS !== 'web' }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [opacity]);
  return <Animated.View accessibilityLabel="Loading" style={[{ height, borderRadius: radius.lg, backgroundColor: '#e3ebe7', opacity }, style]} />;
}

export function Row({ children, style, ...props }: PressableProps & { children: ReactNode; style?: ViewStyle }) {
  return (
    <Pressable {...props} style={({ pressed }) => [styles.row, pressed && props.onPress ? { opacity: 0.7 } : null, style]}>
      {children}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.canvas },
  content: { padding: space.xl, paddingBottom: 120, gap: space.xl },
  card: { backgroundColor: colors.white, borderRadius: radius.lg, ...shadow },
  header: { flexDirection: 'row', alignItems: 'center', gap: space.sm, marginLeft: -10 },
  headerButton: { width: TOUCH, height: TOUCH, alignItems: 'center', justifyContent: 'center', borderRadius: TOUCH / 2 },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: space.sm },
  sectionAction: { minHeight: TOUCH, justifyContent: 'center' },
  button: {
    minHeight: 52,
    borderRadius: radius.pill,
    borderWidth: 1,
    paddingHorizontal: space.xl,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space.sm,
  },
  chip: {
    minHeight: TOUCH,
    paddingHorizontal: space.lg,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.line,
    backgroundColor: colors.white,
    alignItems: 'center',
    justifyContent: 'center',
  },
  segmented: { flexDirection: 'row', backgroundColor: colors.white, borderRadius: radius.pill, padding: 4, borderWidth: 1, borderColor: colors.line },
  segment: { flex: 1, minHeight: 40, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center' },
  iconBadge: { borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  pill: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 8, paddingVertical: 3, borderRadius: radius.pill, alignSelf: 'flex-start' },
  avatar: { backgroundColor: colors.brand700, alignItems: 'center', justifyContent: 'center' },
  meter: { height: 6, borderRadius: 3, overflow: 'hidden', flex: 1 },
  meterFill: { height: 6, borderRadius: 3 },
  empty: { alignItems: 'center', paddingVertical: space.xxl },
  notice: { flexDirection: 'row', alignItems: 'flex-start', gap: space.sm, padding: space.md, borderRadius: radius.md },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, minHeight: 64, paddingVertical: space.sm },
});

// ---- Text fields -----------------------------------------------------------------------

/**
 * One focus indicator per field: the frame around the input turns green while it
 * has focus. Spread `focusProps` on the TextInput and `frame(focused)` on the frame.
 */
export function useFieldFocus() {
  const [focused, setFocused] = useState(false);
  return { focused, focusProps: { onFocus: () => setFocused(true), onBlur: () => setFocused(false) } };
}

/** Frame border for a field. A 2px focus border, with padding trimmed so nothing shifts. */
export function fieldFrame(focused: boolean, invalid = false, paddingHorizontal: number = space.lg): ViewStyle {
  return {
    borderWidth: focused ? 2 : 1,
    borderColor: invalid ? colors.critical : focused ? colors.brand600 : colors.line,
    paddingHorizontal: paddingHorizontal - (focused ? 1 : 0),
  };
}

/** The frame shows focus, so stop the browser drawing a second outline in Expo web. */
// RN's types don't list 'none', but react-native-web passes it through to CSS.
export const bareInput: TextStyle = Platform.OS === 'web' ? ({ outlineStyle: 'none' } as unknown as TextStyle) : {};
