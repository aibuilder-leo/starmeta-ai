import type { WpsRobotMessage } from '@starmeta-ai/contracts/rd';
import { log } from './log';
import type { OfficialWpsClient } from './wps-official';
import { normalizeWpsPrivateMessage } from './wps-stream-event';

type Client = Pick<OfficialWpsClient, 'privateChatId' | 'privateMessages'>;
type Cursor = { chatId?: string; from: number; refreshAt: number; failed: boolean };

// Some installations deliver group mentions over the socket but omit application DMs.
// Use only the two application conversations. The shared inbox deduplicates both transports.
export class WpsPrivateSync {
  private readonly cursors = new Map<string, Cursor>();
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(private readonly client: Client, private readonly companyId: string,
    userIds: string[], private readonly put: (message: WpsRobotMessage) => void,
    private readonly sinceMs: number) {
    for (const id of userIds) this.cursors.set(id, { from: sinceMs, refreshAt: 0, failed: false });
  }

  private async read(user: string, cursor: Cursor, now: number) {
    if (now >= cursor.refreshAt) {
      cursor.chatId = await this.client.privateChatId(user);
      cursor.refreshAt = now + (cursor.chatId ? 300_000 : 30_000);
    }
    const chatId = cursor.chatId;
    const from = Math.max(cursor.from, now - 240_000);
    if (!chatId || this.stopped || now < from) return;
    const batch: { at: number; message: WpsRobotMessage }[] = [];
    const seen = new Set<string>();
    let page: string | undefined;
    do {
      const result = await this.client.privateMessages(chatId, Math.floor(from / 1000), Math.ceil(now / 1000), page);
      if (this.stopped) return;
      for (const item of result.items) {
        const row = normalizeWpsPrivateMessage(item, this.companyId, user, chatId);
        if (row && row.at >= from && row.at <= now) batch.push(row);
      }
      page = result.nextPageToken;
      if (page && (seen.has(page) || seen.size >= 9)) throw new Error('wps_private_page_limit');
      if (page) seen.add(page);
    } while (page);
    for (const row of batch.sort((a, b) => a.at - b.at)) this.put(row.message);
    // Include time for delayed indexing and seconds-only query boundaries. Never import earlier history.
    cursor.from = Math.max(this.sinceMs, now - 15_000);
  }

  async poll(now: number) {
    await Promise.all([...this.cursors].map(async ([user, cursor]) => {
      try {
        await this.read(user, cursor, now);
        if (cursor.failed) log.info('wps_private_recovered');
        cursor.failed = false;
      } catch {
        if (!cursor.failed) log.warn('wps_private_unavailable');
        cursor.failed = true;
        cursor.refreshAt = 0;
      }
    }));
  }

  start() {
    const tick = async () => {
      await this.poll(Date.now());
      if (!this.stopped) this.timer = setTimeout(tick, 5000).unref();
    };
    void tick();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}
