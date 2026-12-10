import { Tabs } from 'expo-router/js-tabs';
import { Hourglass, House, ListOrdered, User, Wallet } from 'lucide-react-native';
import { useEffect } from 'react';
import { Platform } from 'react-native';
import { listenForNotificationTaps, registerForPush } from '@/lib/notifications';
import { colors, font } from '@/lib/theme';

export default function TabsLayout() {
  // Signed in from here on: ask for push once, and route notification taps.
  useEffect(() => {
    void registerForPush();
    return listenForNotificationTaps();
  }, []);

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: colors.brand800,
        tabBarInactiveTintColor: colors.subtle,
        tabBarLabelStyle: { fontFamily: font.semibold, fontSize: 11 },
        tabBarStyle: {
          backgroundColor: 'rgba(255,255,255,0.97)',
          borderTopColor: colors.line,
          ...(Platform.OS === 'web' ? { height: 64, paddingBottom: 8 } : {}),
        },
      }}
    >
      <Tabs.Screen name="index" options={{ title: 'Home', tabBarIcon: ({ color, size }) => <House color={color} size={size} /> }} />
      <Tabs.Screen name="activity" options={{ title: 'Activity', tabBarIcon: ({ color, size }) => <ListOrdered color={color} size={size} /> }} />
      <Tabs.Screen name="payouts" options={{ title: 'Payouts', tabBarIcon: ({ color, size }) => <Hourglass color={color} size={size} /> }} />
      <Tabs.Screen name="wallets" options={{ title: 'Wallets', tabBarIcon: ({ color, size }) => <Wallet color={color} size={size} /> }} />
      <Tabs.Screen name="profile" options={{ title: 'Profile', tabBarIcon: ({ color, size }) => <User color={color} size={size} /> }} />
    </Tabs>
  );
}
