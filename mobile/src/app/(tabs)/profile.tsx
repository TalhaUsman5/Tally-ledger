import Constants from 'expo-constants';
import * as Updates from 'expo-updates';
import { BadgeCheck, Bell, CalendarClock, ChevronRight, Download, Fingerprint, Landmark, LogOut, Percent, ReceiptText, ShieldAlert, Timer } from 'lucide-react-native';
import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { Platform, StyleSheet, Switch, View } from 'react-native';
import { payoutAccountLabel } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { biometricPref, biometricsAvailable } from '@/lib/biometrics';
import { longDate } from '@/lib/dates';
import { type PushSetup, registerForPush } from '@/lib/notifications';
import { useDisputes, usePayoutSchedule, useProfile } from '@/lib/queries';
import { colors, space } from '@/lib/theme';
import { Avatar, Button, Card, Notice, Row, Screen, Skeleton, Text } from '@/ui';

export default function Profile() {
  const { signOut } = useAuth();
  const profile = useProfile();
  const schedule = usePayoutSchedule();
  const disputes = useDisputes();
  const openDisputes = disputes.data?.filter((d) => d.status === 'open').length ?? 0;
  const [bio, setBio] = useState<{ available: boolean; on: boolean } | null>(null);
  const [push, setPush] = useState<PushSetup | null>(null);
  const [update, setUpdate] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    void Promise.all([biometricsAvailable(), biometricPref.get()]).then(([available, on]) => setBio({ available, on }));
    void registerForPush().then(setPush);
  }, []);

  /** OTA: fetch a new JS bundle published with `eas update` and restart into it. */
  async function checkForUpdate() {
    if (!Updates.isEnabled) return setUpdate('Updates are off in development builds and Expo Go.');
    setChecking(true);
    try {
      const result = await Updates.checkForUpdateAsync();
      if (!result.isAvailable) return setUpdate('You’re on the latest version.');
      await Updates.fetchUpdateAsync();
      await Updates.reloadAsync();
    } catch (err) {
      setUpdate(`Couldn’t check for updates: ${(err as Error).message}`);
    } finally {
      setChecking(false);
    }
  }

  const p = profile.data;
  const rows = p
    ? [
        { icon: Landmark, label: 'Payout account', value: payoutAccountLabel(p.payoutAccount) },
        { icon: BadgeCheck, label: 'Verification', value: `Level ${p.kycTier}` },
        { icon: CalendarClock, label: 'Automatic payouts', value: autoPayoutLabel(schedule.data?.schedule) },
        {
          icon: Percent,
          label: 'Marketplace commission',
          value: p.vatBps > 0 ? `${p.commissionBps / 100}% + ${p.vatBps / 100}% VAT` : `${p.commissionBps / 100}%`,
        },
        { icon: Timer, label: 'Refund window', value: `${Math.round(p.payoutHoldSeconds / 86400)} days` },
      ]
    : [];

  return (
    <Screen>
      {p ? (
        <View style={styles.who}>
          <Avatar name={p.name} size={64} />
          <View style={{ flex: 1 }}>
            <Text variant="title" numberOfLines={1}>
              {p.name}
            </Text>
            <Text variant="caption" color={colors.muted}>
              Selling on {p.marketplace} since {longDate(p.createdAt)}
            </Text>
          </View>
        </View>
      ) : (
        <Skeleton height={64} />
      )}

      <Card padded={false} style={{ paddingHorizontal: space.lg }}>
        {rows.map(({ icon: Icon, label, value }) => (
          <Row key={label} style={styles.setting}>
            <Icon size={20} color={colors.muted} />
            <Text variant="label" style={{ flex: 1 }}>
              {label}
            </Text>
            <Text variant="caption" color={colors.subtle}>
              {value}
            </Text>
          </Row>
        ))}
        <Row style={styles.setting} onPress={() => router.push('/withdrawals')} accessibilityRole="button">
          <ReceiptText size={20} color={colors.muted} />
          <Text variant="label" style={{ flex: 1 }}>
            Withdrawal history
          </Text>
          <ChevronRight size={18} color={colors.subtle} />
        </Row>
        <Row style={styles.setting} onPress={() => router.push('/disputes')} accessibilityRole="button">
          <ShieldAlert size={20} color={colors.muted} />
          <Text variant="label" style={{ flex: 1 }}>
            Disputes
          </Text>
          <Text variant="caption" color={openDisputes ? colors.criticalInk : colors.subtle}>
            {openDisputes ? `${openDisputes} open` : 'None open'}
          </Text>
          <ChevronRight size={18} color={colors.subtle} />
        </Row>
      </Card>

      <Card padded={false} style={{ paddingHorizontal: space.lg }}>
        <Row style={styles.setting}>
          <Fingerprint size={20} color={colors.muted} />
          <View style={{ flex: 1 }}>
            <Text variant="label">{Platform.OS === 'ios' ? 'Face ID' : 'Biometrics'} for withdrawals</Text>
            <Text variant="caption" color={colors.subtle}>
              {bio && !bio.available ? 'Not set up on this device' : 'Confirm it’s you before money leaves'}
            </Text>
          </View>
          <Switch
            value={!!bio?.on && bio.available}
            disabled={!bio?.available}
            onValueChange={(on) => {
              setBio((b) => (b ? { ...b, on } : b));
              void biometricPref.set(on);
            }}
            trackColor={{ true: colors.brand600, false: colors.line }}
            accessibilityLabel="Require biometrics for withdrawals"
          />
        </Row>
        <Row style={styles.setting}>
          <Bell size={20} color={colors.muted} />
          <View style={{ flex: 1 }}>
            <Text variant="label">Push notifications</Text>
            <Text variant="caption" color={colors.subtle}>
              {push === null ? 'Checking…' : push.ok ? 'On: sales, payouts and withdrawals' : push.message}
            </Text>
          </View>
        </Row>
        <Row style={styles.setting} onPress={checkForUpdate} accessibilityRole="button" disabled={checking}>
          <Download size={20} color={colors.muted} />
          <View style={{ flex: 1 }}>
            <Text variant="label">{checking ? 'Checking for updates…' : 'Check for updates'}</Text>
            <Text variant="caption" color={colors.subtle}>
              {[`v${Constants.expoConfig?.version ?? '?'}`, Updates.channel || 'dev', Updates.updateId ? `update ${Updates.updateId.slice(0, 8)}` : 'built-in bundle'].join(' · ')}
            </Text>
          </View>
        </Row>
      </Card>
      {update && <Notice tone="good">{update}</Notice>}

      <Button title="Sign out" kind="secondary" icon={LogOut} onPress={() => void signOut()} />
    </Screen>
  );
}

const styles = StyleSheet.create({
  who: { flexDirection: 'row', alignItems: 'center', gap: space.lg },
  setting: { minHeight: 60, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line },
});

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** "Off", "Daily", or "Fridays": set on the web, where switching on takes an authenticator code. */
function autoPayoutLabel(s: { frequency: string; weekday: number | null } | null | undefined): string {
  if (!s) return 'Off';
  return s.frequency === 'daily' ? 'Daily, 9:00' : `${WEEKDAYS[(s.weekday ?? 1) - 1]}s, 9:00`;
}
