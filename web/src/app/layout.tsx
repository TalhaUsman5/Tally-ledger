import type { Metadata, Viewport } from 'next';
import { Plus_Jakarta_Sans } from 'next/font/google';
import './globals.css';

const jakarta = Plus_Jakarta_Sans({ variable: '--font-jakarta', subsets: ['latin'] });

export const metadata: Metadata = {
  title: { default: 'Tally for Vendors', template: '%s · Tally' },
  description: 'Your marketplace earnings, payouts and withdrawals, straight from a double-entry ledger.',
  appleWebApp: { capable: true, title: 'Tally', statusBarStyle: 'default' },
  formatDetection: { telephone: false }, // long references and amounts are not phone numbers
};

export const viewport: Viewport = { themeColor: '#0e5436' };

export default function RootLayout({ children }: LayoutProps<'/'>) {
  return (
    <html lang="en" className={`${jakarta.variable} h-full antialiased`}>
      <body className="min-h-full font-sans">{children}</body>
    </html>
  );
}
