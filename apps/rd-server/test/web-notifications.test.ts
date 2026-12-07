import { expect, it } from 'vitest';
import { defaultNotificationPrefs, newNotifications } from '../../web/src/v3/notifications';

const card = (id: string, state: string, waitReason: string | null, actionableByMe = true) => ({ id, publicNumber: 'W-' + id, state, waitReason,
  handling: { kind: 'gate', since: '2026-12-01T00:00:00.000Z', actionableByMe, handlers: [] } }) as never;

it('notifies once for newly waiting items the user can act on, honouring per-event preferences (T20)', () => {
  const prefs = { ...defaultNotificationPrefs, enabled: true, failed: false };
  const first = newNotifications(null, [card('1', 'waiting', 'gate')], prefs);
  expect(first.notices).toEqual([]);
  const next = newNotifications(first.keys, [card('1', 'waiting', 'gate'), card('2', 'review', 'review'), card('3', 'failed', null), card('4', 'waiting', 'gate', false)], prefs);
  expect(next.notices.map((notice) => notice.title)).toEqual(['W-2 有成果等你审阅']);
  expect(newNotifications(next.keys, [card('5', 'waiting', 'question')], { ...prefs, enabled: false }).notices).toEqual([]);
});
