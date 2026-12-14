import { Logger } from '@nestjs/common';

export interface Alert {
  /** A stable name for routing and dedupe, e.g. reconciliation_failed. */
  name: string;
  severity: 'critical' | 'warning' | 'resolved';
  summary: string;
  details?: Record<string, unknown>;
}

export const ALERTS = Symbol('ALERTS');

/**
 * Pages a human. Every alert is logged at error level with alert=true (so a log
 * pipeline can route on it) and, when ALERT_WEBHOOK_URL is set, posted to that
 * webhook as {"text": ...}, the shape Slack, Discord (/slack) and most chat
 * tools accept. A webhook failure is logged, never thrown: alerting must not
 * break the job that raised the alert.
 */
export class Alerts {
  private readonly logger = new Logger('Alerts');

  constructor(private readonly webhookUrl?: string) {}

  async send(alert: Alert): Promise<void> {
    this.logger.error({ msg: alert.summary, alert: true, alertName: alert.name, severity: alert.severity, ...alert.details });
    if (!this.webhookUrl) return;
    const icon = alert.severity === 'resolved' ? '✅' : alert.severity === 'critical' ? '🚨' : '⚠️';
    try {
      const res = await fetch(this.webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: `${icon} ${alert.summary}` }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) this.logger.warn(`alert webhook answered ${res.status}`);
    } catch (err) {
      this.logger.warn(`alert webhook failed: ${(err as Error).message}`);
    }
  }
}
