import { ReceiptText } from 'lucide-react-native';
import { useMemo, useState } from 'react';
import { ActivityIndicator, RefreshControl, SectionList, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ActivityRow } from '@/features/activity';
import type { ActivityItem } from '@/lib/api';
import { dayKey, dayLabel } from '@/lib/dates';
import { useActivity } from '@/lib/queries';
import { colors, radius, space } from '@/lib/theme';
import { EmptyState, ErrorState, Segmented, Skeleton, Text } from '@/ui';

type Filter = 'all' | 'in' | 'out';

export default function Activity() {
  const [filter, setFilter] = useState<Filter>('all');
  const q = useActivity(filter === 'all' ? undefined : filter);

  // Group by day in Lagos time. Pages load as you scroll (keyset cursor, so
  // new sales arriving meanwhile never shift or duplicate rows).
  const sections = useMemo(() => {
    const items = q.data?.pages.flatMap((p) => p.data) ?? [];
    const out: { key: string; title: string; data: ActivityItem[] }[] = [];
    for (const item of items) {
      const key = dayKey(item.effectiveAt);
      const last = out.at(-1);
      if (last?.key === key) last.data.push(item);
      else out.push({ key, title: dayLabel(item.effectiveAt), data: [item] });
    }
    return out;
  }, [q.data]);

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <View style={styles.header}>
        <Text variant="title" accessibilityRole="header">
          Activity
        </Text>
        <Text variant="caption" color={colors.muted}>
          Every movement in your wallets, straight from the ledger.
        </Text>
        <View style={{ marginTop: space.md }}>
          <Segmented<Filter>
            label="Filter"
            value={filter}
            onChange={setFilter}
            options={[
              { value: 'all', label: 'All' },
              { value: 'in', label: 'Money in' },
              { value: 'out', label: 'Money out' },
            ]}
          />
        </View>
      </View>
      {q.isPending ? (
        <View style={{ padding: space.xl }}>
          <Skeleton height={420} />
        </View>
      ) : q.isError ? (
        <View style={{ padding: space.xl }}>
          <ErrorState message={q.error.message} onRetry={() => q.refetch()} />
        </View>
      ) : (
        <SectionList
          sections={sections}
          keyExtractor={(item) => `${item.journalId}-${item.currency}`}
          renderItem={({ item }) => (
            <View style={styles.rowWrap}>
              <ActivityRow item={item} />
            </View>
          )}
          renderSectionHeader={({ section }) => (
            <Text variant="tiny" color={colors.subtle} style={styles.day} accessibilityRole="header">
              {section.title.toUpperCase()}
            </Text>
          )}
          stickySectionHeadersEnabled={false}
          contentContainerStyle={styles.list}
          onEndReachedThreshold={0.4}
          onEndReached={() => q.hasNextPage && !q.isFetchingNextPage && q.fetchNextPage()}
          ListFooterComponent={q.isFetchingNextPage ? <ActivityIndicator color={colors.brand700} style={{ margin: space.lg }} /> : undefined}
          ListEmptyComponent={<EmptyState icon={ReceiptText} title="Nothing here yet" body="Try another filter, or make a sale." />}
          refreshControl={<RefreshControl refreshing={q.isRefetching && !q.isFetchingNextPage} onRefresh={() => void q.refetch()} tintColor={colors.brand700} />}
        />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.canvas },
  header: { paddingHorizontal: space.xl, paddingTop: space.xl, paddingBottom: space.sm, gap: 4 },
  list: { paddingHorizontal: space.xl, paddingBottom: 120 },
  day: { marginTop: space.lg, marginBottom: space.xs, letterSpacing: 0.6 },
  rowWrap: { backgroundColor: colors.white, paddingHorizontal: space.lg, borderRadius: radius.md, marginBottom: 6 },
});
