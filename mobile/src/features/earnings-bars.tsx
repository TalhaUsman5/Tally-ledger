import { useState } from 'react';
import { type LayoutChangeEvent, Pressable, StyleSheet, View } from 'react-native';
import Svg, { Line, Path, Text as SvgText } from 'react-native-svg';
import type { EarningsMonth } from '@/lib/api';
import { monthShort } from '@/lib/dates';
import { formatMoney, toChartNumber } from '@/lib/money';
import { colors, font, space } from '@/lib/theme';
import { Text } from '@/ui';

const HEIGHT = 150;
const PAD = { top: 22, bottom: 22 };
const BAR_MAX = 24;

/** Rounded top, square base: the data end is the rounded one. */
const barPath = (x: number, y: number, w: number, h: number, r: number) => {
  const rr = Math.min(r, w / 2, h);
  return `M${x},${y + h} V${y + rr} Q${x},${y} ${x + rr},${y} H${x + w - rr} Q${x + w},${y} ${x + w},${y + rr} V${y + h} Z`;
};

/**
 * Net earnings by month: one series, thin rounded columns, a hairline
 * baseline, a label only on the latest bar. Tap a month to read it; screen
 * readers get every month as a list instead of the drawing.
 */
export function EarningsBars({ months, currency }: { months: EarningsMonth[]; currency: string }) {
  const [width, setWidth] = useState(0);
  const [active, setActive] = useState<number | null>(null);
  const values = months.map((m) => Math.max(0, toChartNumber(m.net, currency)));
  const max = Math.max(...values, 1);
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  const slot = width / Math.max(months.length, 1);
  const barW = Math.min(BAR_MAX, slot * 0.5);
  const shown = active ?? months.length - 1;
  const summary = months.map((m) => `${monthShort(m.month)} ${formatMoney(m.net, currency)}`).join(', ');

  return (
    <View onLayout={(e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width)}>
      <View style={styles.readout} accessibilityLiveRegion="polite">
        <Text variant="caption" color={colors.muted}>
          {months[shown] ? `${monthShort(months[shown].month)} · ${months[shown].orders} orders` : ''}
        </Text>
        <Text variant="heading" tabular>
          {months[shown] ? formatMoney(months[shown].net, currency) : ''}
        </Text>
      </View>
      <View accessible accessibilityRole="image" accessibilityLabel={`Net earnings by month: ${summary}`}>
        {width > 0 && (
          <Svg width={width} height={HEIGHT}>
            <Line x1={0} x2={width} y1={HEIGHT - PAD.bottom} y2={HEIGHT - PAD.bottom} stroke={colors.axis} strokeWidth={1} />
            {months.map((m, i) => {
              const h = Math.max(2, (values[i]! / max) * plotH);
              const x = i * slot + (slot - barW) / 2;
              const y = HEIGHT - PAD.bottom - h;
              const isShown = i === shown;
              return (
                <Path key={m.month} d={barPath(x, y, barW, h, 4)} fill={isShown ? colors.brand700 : colors.brand300} />
              );
            })}
            {months.map((m, i) => (
              <SvgText
                key={`l-${m.month}`}
                x={i * slot + slot / 2}
                y={HEIGHT - 6}
                fontSize={11}
                fontFamily={font.semibold}
                fill={i === shown ? colors.ink : colors.subtle}
                textAnchor="middle"
              >
                {monthShort(m.month)}
              </SvgText>
            ))}
          </Svg>
        )}
        {/* Whole-slot touch targets, bigger than the bars. */}
        <View style={StyleSheet.absoluteFill}>
          <View style={{ flexDirection: 'row', flex: 1 }}>
            {months.map((m, i) => (
              <Pressable
                key={m.month}
                style={{ flex: 1 }}
                onPress={() => setActive(i)}
                accessibilityElementsHidden
                importantForAccessibility="no"
              />
            ))}
          </View>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  readout: { marginBottom: space.sm, gap: 2 },
});
