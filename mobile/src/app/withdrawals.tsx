import { router } from 'expo-router';
import { Landmark } from 'lucide-react-native';
import { WithdrawalRow } from '@/features/withdrawal-row';
import { useWithdrawals } from '@/lib/queries';
import { Button, Card, EmptyState, ErrorState, Header, Screen, Skeleton } from '@/ui';

export default function Withdrawals() {
  const q = useWithdrawals({ poll: true });
  return (
    <Screen edges={['top', 'bottom']} refreshing={q.isRefetching} onRefresh={() => q.refetch()}>
      <Header title="Withdrawals" subtitle="Every payout to your bank, and where it is" />
      {q.isPending ? (
        <Skeleton height={300} />
      ) : q.isError ? (
        <ErrorState message={q.error.message} onRetry={() => q.refetch()} />
      ) : q.data.length ? (
        <Card style={{ paddingVertical: 0 }}>
          {q.data.slice(0, 30).map((w) => (
            <WithdrawalRow key={w.id} w={w} />
          ))}
        </Card>
      ) : (
        <EmptyState icon={Landmark} title="No withdrawals yet" body="Your first payout to the bank will show up here." />
      )}
      <Button title="New withdrawal" onPress={() => router.push('/withdraw')} />
    </Screen>
  );
}
