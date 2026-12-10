import { View } from 'react-native';
import Svg, { Rect } from 'react-native-svg';
import { colors } from '@/lib/theme';
import { Text } from '@/ui';

/** The Tally mark: two ledger columns that balance (same as the web logo). */
export function Logo({ size = 36 }: { size?: number }) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }} accessible accessibilityLabel="Tally">
      <Svg width={size} height={size} viewBox="0 0 32 32">
        <Rect width={32} height={32} rx={10} fill={colors.brand800} />
        <Rect x={8} y={9} width={6.5} height={14} rx={3.25} fill={colors.brand300} />
        <Rect x={17.5} y={13} width={6.5} height={10} rx={3.25} fill={colors.white} />
        <Rect x={8} y={24.5} width={16} height={1.6} rx={0.8} fill={colors.brand200} />
      </Svg>
      <Text variant="heading" style={{ fontSize: 20, fontFamily: 'PlusJakartaSans_800ExtraBold', letterSpacing: -0.3 }}>
        Tally
      </Text>
    </View>
  );
}
