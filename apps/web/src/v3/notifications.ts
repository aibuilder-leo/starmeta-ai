import type { V3SessionCard } from './types';

/** 通知偏好（T20）：按事件类别开关，保存在本浏览器。通知只是入口，处理仍在工作项页完成。 */
export interface NotificationPrefs { enabled: boolean; gate: boolean; review: boolean; failed: boolean; question: boolean }
export const defaultNotificationPrefs: NotificationPrefs = { enabled: false, gate: true, review: true, failed: true, question: true };
const key = 'starmate-notification-prefs';

export function readNotificationPrefs(): NotificationPrefs {
  try { return { ...defaultNotificationPrefs, ...(JSON.parse(localStorage.getItem(key) ?? '{}') as Partial<NotificationPrefs>) }; }
  catch { return defaultNotificationPrefs; }
}
export function saveNotificationPrefs(prefs: NotificationPrefs): void {
  try { localStorage.setItem(key, JSON.stringify(prefs)); } catch { /* Preferences stay in memory. */ }
}

/** 服务端按账号保存的偏好；读取失败时退回本浏览器的副本。 */
export async function loadNotificationPrefs(read: () => Promise<{ prefs: NotificationPrefs }>): Promise<NotificationPrefs> {
  try {
    const { prefs } = await read();
    saveNotificationPrefs(prefs);
    return prefs;
  } catch { return readNotificationPrefs(); }
}

export function notificationSupported(): boolean {
  return 'Notification' in globalThis;
}

type Category = 'gate' | 'review' | 'failed' | 'question';
function categoryOf(item: V3SessionCard): Category | undefined {
  if (item.state === 'failed') return 'failed';
  if (item.state === 'review' || item.waitReason === 'review') return 'review';
  if (item.waitReason === 'gate') return 'gate';
  if (item.waitReason === 'question') return 'question';
  return undefined;
}
const sentence: Record<Category, string> = { gate: '有高风险操作等你审批', review: '有成果等你审阅', failed: '工作项没有完成', question: '有问题等你回答' };

/** 只为“新出现且我能处理”的待处理事项生成通知；首次读取只记基线，不弹。 */
export function newNotifications(previous: ReadonlySet<string> | null, inbox: readonly V3SessionCard[], prefs: NotificationPrefs) {
  const keys = new Set(inbox.map((item) => `${item.id}:${item.state}:${item.waitReason ?? ''}`));
  if (!previous || !prefs.enabled) return { keys, notices: [] as Array<{ tag: string; title: string; body: string; publicNumber: string }> };
  const notices = inbox.flatMap((item) => {
    const tag = `${item.id}:${item.state}:${item.waitReason ?? ''}`;
    const category = categoryOf(item);
    if (previous.has(tag) || !category || !prefs[category] || item.handling?.actionableByMe === false) return [];
    return [{ tag, title: `${item.publicNumber} ${sentence[category]}`, body: '在 SkyCoder 中打开工作项处理', publicNumber: item.publicNumber }];
  });
  return { keys, notices };
}
