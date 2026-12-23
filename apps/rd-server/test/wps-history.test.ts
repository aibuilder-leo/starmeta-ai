import type { WpsRobotMessage } from '@starmeta-ai/contracts/rd';
import { expect, it, vi } from 'vitest';
import type { OfficialWpsClient } from '../src/wps-official';
import { WpsHistorySync } from '../src/wps-history';

const since = Date.parse('2026-12-15T00:00:00.500Z');
const now = since + 10_000;
const tenant = 'tenant';

function message(user: string, position: number) {
  return {
    chat_id: `chat-${user}`, id: `msg-${user}-${position}`, position, ctime: since + position * 1000,
    sender: { company_id: tenant, type: 'user', id: user },
    type: 'text', content: { text: { content: `消息 ${position}` } },
  };
}

function fixture() {
  const client = {
    privateChatId: vi.fn(async (user: string): Promise<string | undefined> => `chat-${user}`),
    privateMessages: vi.fn<OfficialWpsClient['privateMessages']>().mockResolvedValue({ items: [] }),
  };
  const received: WpsRobotMessage[] = [];
  const sync = new WpsHistorySync(client, tenant, ['a', 'b'], event => received.push(event), since);
  return { client, received, sync };
}

it('queries each pilot chat in seconds and orders millisecond messages across pages', async () => {
  const { client, received, sync } = fixture();
  client.privateMessages.mockImplementation(async (chat, _start, _end, token) => {
    if (chat !== 'chat-a') return { items: [] };
    if (token === 'next') return { items: [message('a', 1)] };
    return { items: [message('a', 3), message('a', 2)], nextPageToken: 'next' };
  });
  await sync.poll(now);
  expect(client.privateChatId).toHaveBeenCalledWith('a');
  expect(client.privateChatId).toHaveBeenCalledWith('b');
  const pages = client.privateMessages.mock.calls;
  expect(pages.filter(([chat]) => chat === 'chat-b')).toHaveLength(1);
  expect(pages.filter(([chat]) => chat === 'chat-a').map(([, , , token]) => token)).toEqual([undefined, 'next']);
  for (const [, start, end] of pages) {
    expect(start).toBe(Math.floor(since / 1000));
    expect(end).toBe(Math.ceil(now / 1000));
  }
  expect(received).toEqual([1, 2, 3].map(i => ({
    companyId: tenant, senderId: 'a', chatId: 'chat-a', chatType: 'p2p',
    messageId: `msg-a-${i}`, sendTime: Math.floor(since / 1000) + i, text: `消息 ${i}`,
  })));
});

it('rejects stale messages, foreign senders, bot echoes and messages for another pilot chat', async () => {
  const { client, received, sync } = fixture();
  const item = message('a', 1);
  client.privateMessages.mockImplementation(async chat => ({ items: chat === 'chat-a' ? [
    { ...item, id: 'stale', ctime: since - 1 },
    { ...item, id: 'future', ctime: now + 1 },
    { ...item, id: 'foreign', sender: { ...item.sender, company_id: 'other' } },
    { ...item, id: 'echo', sender: { ...item.sender, type: 'sp' } },
    { ...item, id: 'wrong-sender', sender: { ...item.sender, id: 'b' } },
    { ...item, id: 'wrong-chat', chat_id: 'chat-b' },
    message('b', 2),
    message('a', 3),
  ] : [] }));
  await sync.poll(now);
  expect(received.map(event => event.messageId)).toEqual(['msg-a-3']);
});

it('skips unsupported attachments without losing the next plain text message', async () => {
  const { client, received, sync } = fixture();
  const entry = message('b', 1);
  client.privateChatId.mockImplementation(async user => user === 'b' ? 'chat-b' : undefined);
  client.privateMessages.mockResolvedValue({ items: [
    { ...entry, id: 'file', type: 'file' },
    { ...entry, content: { ...entry.content, attachment: { id: 'unknown' } } },
    message('b', 2),
  ] });
  await sync.poll(now);
  expect(client.privateMessages).toHaveBeenCalledTimes(1);
  expect(received.map(event => event.messageId)).toEqual(['msg-b-2']);
});

it('continues the second private conversation when fetching the first one fails', async () => {
  const { client, received, sync } = fixture();
  client.privateMessages.mockImplementation(async chat => {
    if (chat === 'chat-a') throw new Error('wps_unavailable');
    return { items: [message('b', 1)] };
  });
  await sync.poll(now);
  expect(received.map(event => event.messageId)).toEqual(['msg-b-1']);
});

const bot = { id: 'sp-1', type: 'sp', company_id: tenant };
const groupMessage = {
  ...message('a', 1), chat_id: 'team', quote_msg_id: 'original',
  mentions: [{ type: 'user', id: '1', identity: bot }],
  content: { text: { content: '<at id="1">星伴</at> 派活 示例' } },
};
function groupFixture(items: unknown[]) {
  const client = { privateChatId: vi.fn(), privateMessages: vi.fn<OfficialWpsClient['privateMessages']>().mockResolvedValue({ items }) };
  const received: WpsRobotMessage[] = [];
  const verifiedGroup = vi.fn<() => Promise<Set<string> | undefined>>().mockResolvedValue(new Set(['a', 'b']));
  const sync = new WpsHistorySync(client, tenant, [], event => received.push(event), since,
    { groups: ['team'], appId: 'app', botId: bot.id, verifiedGroup });
  return { client, received, sync, verifiedGroup };
}

it('recovers only authenticated group mentions, using the pinned tenant principal when WPS omits app_id', async () => {
  const { client, received, sync } = groupFixture([
    { ...groupMessage, ctime: since - 1 }, { ...groupMessage, ctime: now + 1 },
    { ...groupMessage, mentions: [] }, { ...groupMessage, chat_id: 'other' },
    ...[{ id: 'outside' }, { company_id: 'other' }, { type: 'sp' }, { app_id: 'app' }].map(fields =>
      ({ ...groupMessage, sender: { ...groupMessage.sender, ...fields } })),
    ...[{ id: 'sp-2' }, { company_id: 'other' }, { type: 'user' }, { app_id: 'other' }].map(fields =>
      ({ ...groupMessage, mentions: [{ ...groupMessage.mentions[0], identity: { ...bot, ...fields } }] })),
    groupMessage,
  ]);
  await sync.poll(now);
  expect(client.privateChatId).not.toHaveBeenCalled();
  expect(received).toEqual([{ companyId: tenant, senderId: 'a', messageId: groupMessage.id, chatId: 'team', chatType: 'group',
    sendTime: Math.floor(groupMessage.ctime / 1000), text: '派活 示例', quoteMsgId: 'original' }]);
});

it('does not read an unverified group or deliver commands across a roster change', async () => {
  const { client, received, verifiedGroup, sync } = groupFixture([groupMessage]);
  verifiedGroup.mockResolvedValueOnce(undefined);
  await sync.poll(since + 100);
  expect(client.privateMessages).not.toHaveBeenCalled();
  verifiedGroup.mockResolvedValueOnce(new Set(['a', 'b'])).mockResolvedValueOnce(undefined);
  await sync.poll(now);
  await sync.poll(now + 3000);
  expect(received).toEqual([]);
});

it('does not grant a partial history page when a later page fails', async () => {
  const { client, received, sync } = groupFixture([groupMessage]);
  client.privateMessages.mockResolvedValueOnce({ items: [groupMessage], nextPageToken: 'next' }).mockRejectedValueOnce(new Error('offline'));
  await sync.poll(now);
  expect(received).toEqual([]);
  await sync.poll(now + 1000);
  expect(received.map(m => m.messageId)).toEqual([groupMessage.id]);
});
