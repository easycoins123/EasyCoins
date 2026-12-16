import { Inject, Injectable } from '@nestjs/common';
import type { Fulfillment, Prisma } from '@prisma/client';

import { AppLogger } from '../../common/logging/app-logger.service';
import { APP_CONFIG } from '../../config/config.module';
import type { AppConfig } from '../../config/environment';
import { PrismaService } from '../../database/prisma.service';

/** How long after the first alert an unbought card earns a reminder. */
const LATE_AFTER_MS = 10 * 60 * 1000;

/** Short, because a customer's request waits on it. */
const SEND_TIMEOUT_MS = 3_000;

/** After a failed send, how long customer requests stop trying. */
const FAILURE_PAUSE_MS = 60 * 1000;

/** One pass never sends more than this, so a backlog cannot stall a sweep. */
const MAX_PER_PASS = 20;

/** Order states in which a card should still be bought. */
const LIVE_ORDER_STATES = ['PAID', 'PROCESSING', 'FULFILLMENT_PENDING', 'FULFILLMENT_PROCESSING'] as const;

const ALERT_INCLUDE = {
  order: { select: { orderNumber: true } },
  orderItem: { select: { platform: { select: { name: true } } } },
} as const;

type AlertJob = Prisma.FulfillmentGetPayload<{ include: typeof ALERT_INCLUDE }>;

type AlertState = Pick<Fulfillment, 'status' | 'readyAlertedAt' | 'lateAlertedAt'>;

/**
 * Telling the operators, on their phones, that a card is listed and waiting.
 *
 * Sent to one Telegram chat both operators are in. What is owed is read from
 * the database rather than remembered, so an alert that failed to send is still
 * owed and the next pass sends it.
 *
 * An alert is never allowed to fail the thing that caused it: the customer
 * listed their card whether or not a phone buzzed.
 */
@Injectable()
export class OperatorAlertService {
  private pausedUntil = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: AppLogger,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  get isConfigured(): boolean {
    return Boolean(this.config.telegramBotToken && this.config.telegramChatId);
  }

  /**
   * Sends whatever one order is owed, from a customer's request.
   *
   * The order page polls while the customer waits, which makes it the timer a
   * serverless host does not have. The rows are already loaded by the caller,
   * so a poll with nothing due costs no query.
   */
  async nudge(orderId: string, jobs: readonly AlertState[]): Promise<void> {
    const now = new Date();
    if (!this.isConfigured || now.getTime() < this.pausedUntil || !jobs.some((job) => isDue(job, now))) {
      return;
    }

    try {
      await this.sendDue(now, orderId);
    } catch (error) {
      this.logger.error('operator alert pass failed', {
        orderId,
        reason: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  /** Sends every alert that is owed, for one order or for all. Returns how many went out. */
  async sendDue(now = new Date(), orderId?: string): Promise<number> {
    if (!this.isConfigured) {
      return 0;
    }

    const jobs = await this.prisma.fulfillment.findMany({
      where: {
        orderId,
        status: 'READY',
        order: { status: { in: [...LIVE_ORDER_STATES] } },
        OR: [
          { readyAlertedAt: null },
          { lateAlertedAt: null, readyAlertedAt: { lte: lateCutoff(now) } },
        ],
      },
      orderBy: { readyAt: 'asc' },
      take: MAX_PER_PASS,
      include: ALERT_INCLUDE,
    });

    let sent = 0;
    for (const job of jobs) {
      const outcome = await this.alert(job, now);
      if (outcome === 'failed') {
        break; // The channel is down. The rest stay owed.
      }
      if (outcome === 'sent') {
        sent += 1;
      }
    }
    return sent;
  }

  /** Sends a test message, so an operator sees the channel work before an order depends on it. */
  async sendTest(operatorName: string): Promise<boolean> {
    return (
      this.isConfigured &&
      this.send(`✅ ההתראות של EasyCoins עובדות. נשלח על ידי ${escapeHtml(operatorName)}.`)
    );
  }

  /**
   * Claims one alert, then sends it.
   *
   * Stamped before sending, with a conditional UPDATE, so two requests arriving
   * together buzz the phone once. A failed send takes the stamp back.
   */
  private async alert(job: AlertJob, now: Date): Promise<'sent' | 'skipped' | 'failed'> {
    const column = job.readyAlertedAt ? 'lateAlertedAt' : 'readyAlertedAt';

    const claimed = await this.prisma.fulfillment.updateMany({
      where: { id: job.id, status: 'READY', [column]: null },
      data: { [column]: now },
    });
    if (claimed.count !== 1) {
      return 'skipped';
    }

    if (await this.send(this.compose(job, column === 'lateAlertedAt', now))) {
      return 'sent';
    }

    await this.prisma.fulfillment.updateMany({
      where: { id: job.id, [column]: now },
      data: { [column]: null },
    });
    return 'failed';
  }

  /** Card, price, platform and link. No customer detail leaves for a chat app. */
  private compose(job: AlertJob, late: boolean, now: Date): string {
    const waitedMs = now.getTime() - (job.readyAt ?? now).getTime();
    const minutes = Math.max(0, Math.floor(waitedMs / 60_000));
    const instruction = job.customerInstruction as {
      playerName?: string;
      deliveredCoins?: number;
      trades?: { binPrice: number }[];
    } | null;
    const platform = job.orderItem.platform.name as { he?: string; en?: string };

    const lines = [
      late ? `⏰ <b>לקוח מחכה כבר ${minutes} דקות</b>` : '🟢 <b>קלף מוכן לרכישה</b>',
      `הזמנה ${escapeHtml(job.order.orderNumber)}`,
      `פלטפורמה: ${escapeHtml(platform.he ?? platform.en ?? '')}`,
      `קלף: <code>${escapeHtml(instruction?.playerName ?? '')}</code>`,
      // Plain digits inside <code>: one tap copies a number the game accepts.
      ...(instruction?.trades ?? []).map((trade) => `מחיר BIN: <code>${trade.binPrice}</code>`),
      `הלקוח מקבל: ${(instruction?.deliveredCoins ?? 0).toLocaleString('en-US')} קוינס`,
    ];
    if (job.operatorId) {
      lines.push(`משויך ל: ${escapeHtml(job.operatorId)}`);
    }
    if (this.config.adminBaseUrl) {
      const url = `${this.config.adminBaseUrl}/jobs/${job.id}`;
      lines.push(`<a href="${escapeHtml(url)}">פתיחה באדמין</a>`);
    }
    return lines.join('\n');
  }

  private async send(text: string): Promise<boolean> {
    try {
      const response = await fetch(
        `https://api.telegram.org/bot${this.config.telegramBotToken}/sendMessage`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: this.config.telegramChatId,
            text,
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true },
          }),
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        },
      );
      if (response.ok) {
        this.pausedUntil = 0;
        return true;
      }
      this.logger.error('operator alert rejected by Telegram', { status: response.status });
    } catch (error) {
      // The name only. The URL carries the bot token, and some fetch errors
      // quote the URL in their message.
      this.logger.error('operator alert could not be sent', {
        reason: error instanceof Error ? error.name : 'unknown',
      });
    }
    this.pausedUntil = Date.now() + FAILURE_PAUSE_MS;
    return false;
  }
}

function lateCutoff(now: Date): Date {
  return new Date(now.getTime() - LATE_AFTER_MS);
}

function isDue(job: AlertState, now: Date): boolean {
  if (job.status !== 'READY') {
    return false;
  }
  return !job.readyAlertedAt || (!job.lateAlertedAt && job.readyAlertedAt <= lateCutoff(now));
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
