import type { WpsGroupSyncConfig, WpsRobotMessage } from '@starmeta-ai/contracts/rd';
import { log } from './log';
import type { OfficialWpsClient } from './wps-official';
import { normalizeWpsGroupMention, normalizeWpsPrivateMessage } from './wps-stream-event';

type Client = Pick<OfficialWpsClient, 'privateChatId' | 'privateMessages'>;
type GroupSync = WpsGroupSyncConfig & {
  appId: string;
  verifiedGroup(chatId: string): Promise<ReadonlySet<string> | undefined>;
};
type Cursor = { from: number; failed: boolean } & (
  { user: string; chatId?: string; refreshAt: number } | { group: GroupSync; chatId: string }
);

// The signed stream and authenticated history share the same (chat, message) inbox.
export class WpsHistorySync {
  private readonly cursors: Cursor[] = [];
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(private readonly client: Client, private readonly companyId: string,
    userIds: string[], private readonly put: (message: WpsRobotMessage) => void,
    sinceMs: number, group?: GroupSync) {
    for (const user of new Set(userIds)) this.cursors.push({ user, from: sinceMs, refreshAt: 0, failed: false });
    if (group) for (const chatId of group.groups) this.cursors.push({ chatId, group, from: sinceMs, failed: false });
  }

  private async read(cursor: Cursor, now: number) {
    if ('user' in cursor && now >= cursor.refreshAt) {
      cursor.chatId = await this.client.privateChatId(cursor.user);
      cursor.refreshAt = now + (cursor.chatId ? 300_000 : 30_000);
    }
    const chatId = cursor.chatId;
    const from = Math.max(cursor.from, now - 240_000);
    if (!chatId || this.stopped || now < from) return;
    async function verify() {
      if (!('group' in cursor)) return;
      const members = await cursor.group.verifiedGroup(cursor.chatId);
      if (!members) {
        // A roster change must not become a backlog when the previous members return.
        cursor.from = now + 1;
        throw new Error('wps_group_not_verified');
      }
      return members;
    }
    const members = await verify();
    if (this.stopped) return;
    const batch: { at: number; message: WpsRobotMessage }[] = [];
    const seen = new Set<string>();
    let page: string | undefined;
    do {
      const result = await this.client.privateMessages(chatId, Math.floor(from / 1000), Math.ceil(now / 1000), page);
      if (this.stopped) return;
      for (const item of result.items) {
        const row = 'user' in cursor ? normalizeWpsPrivateMessage(item, this.companyId, cursor.user, chatId)
          : normalizeWpsGroupMention(item, { companyId: this.companyId, appId: cursor.group.appId, botId: cursor.group.botId }, chatId);
        if (members && row && !members.has(row.message.senderId)) continue;
        if (row && row.at >= from && row.at <= now) batch.push(row);
      }
      page = result.nextPageToken;
      if (page && (seen.has(page) || seen.size >= 9)) throw new Error('wps_history_page_limit');
      if (page) seen.add(page);
    } while (page);
    if (members && batch.length) await verify();
    if (this.stopped) return;
    for (const row of batch.sort((a, b) => a.at - b.at)) this.put(row.message);
    // Include time for delayed indexing and seconds-only query boundaries. Never import earlier history.
    cursor.from = Math.max(cursor.from, now - 15_000);
  }

  async poll(now: number) {
    await Promise.all(this.cursors.map(async cursor => {
      try {
        await this.read(cursor, now);
        if (cursor.failed) log.info('user' in cursor ? 'wps_private_recovered' : 'wps_group_recovered');
        cursor.failed = false;
      } catch {
        if (!cursor.failed) log.warn('user' in cursor ? 'wps_private_unavailable' : 'wps_group_unavailable');
        cursor.failed = true;
        if ('user' in cursor) cursor.refreshAt = 0;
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
