import type { WpsRobotMessage } from '@starmeta-ai/contracts/rd';
import { expect, it, vi } from 'vitest';
import type { OfficialWpsClient } from '../src/wps-official';
import { WpsPrivateSync } from '../src/wps-private';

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
  const sync = new WpsPrivateSync(client, tenant, ['a', 'b'], event => received.push(event), since);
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
