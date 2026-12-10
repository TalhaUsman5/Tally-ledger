/** Expo's push service: one API for APNs (iOS) and FCM (Android). */

export interface PushMessage {
  to: string;
  title: string;
  body: string;
  data?: Record<string, unknown>;
  sound?: 'default';
  channelId?: string;
}

export type PushTicket = { status: 'ok'; id: string } | { status: 'error'; message: string; details?: { error?: string } };
export type PushReceipt = { status: 'ok' } | { status: 'error'; message: string; details?: { error?: string } };

export interface PushClient {
  /** Returns one ticket per message, in order. */
  send(messages: PushMessage[]): Promise<PushTicket[]>;
  /** Receipts for tickets Expo has finished handing to Apple/Google. */
  receipts(ticketIds: string[]): Promise<Record<string, PushReceipt>>;
}

export const PUSH_CLIENT = Symbol('PUSH_CLIENT');

export const EXPO_PUSH_TOKEN = /^Expo(nent)?PushToken\[[A-Za-z0-9_\-:]+\]$/;

const EXPO_API = 'https://exp.host/--/api/v2/push';

export class ExpoPushClient implements PushClient {
  constructor(private readonly accessToken?: string) {}

  async send(messages: PushMessage[]): Promise<PushTicket[]> {
    const tickets: PushTicket[] = [];
    for (let i = 0; i < messages.length; i += 100) {
      const res = await this.post<{ data: PushTicket[] }>('/send', messages.slice(i, i + 100));
      tickets.push(...res.data);
    }
    return tickets;
  }

  async receipts(ticketIds: string[]): Promise<Record<string, PushReceipt>> {
    const out: Record<string, PushReceipt> = {};
    for (let i = 0; i < ticketIds.length; i += 1000) {
      const res = await this.post<{ data: Record<string, PushReceipt> }>('/getReceipts', { ids: ticketIds.slice(i, i + 1000) });
      Object.assign(out, res.data);
    }
    return out;
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(EXPO_API + path, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        ...(this.accessToken ? { authorization: `Bearer ${this.accessToken}` } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Expo push ${path} returned ${res.status}`);
    return (await res.json()) as T;
  }
}

/** Records messages instead of sending them. Tokens containing "gone" act uninstalled. */
export class FakePushClient implements PushClient {
  readonly sent: PushMessage[] = [];
  private seq = 0;

  async send(messages: PushMessage[]): Promise<PushTicket[]> {
    this.sent.push(...messages);
    return messages.map((m) =>
      m.to.includes('gone')
        ? { status: 'error', message: 'not registered', details: { error: 'DeviceNotRegistered' } }
        : { status: 'ok', id: `ticket-${++this.seq}` },
    );
  }

  async receipts(ticketIds: string[]): Promise<Record<string, PushReceipt>> {
    return Object.fromEntries(ticketIds.map((id) => [id, { status: 'ok' } as const]));
  }
}
