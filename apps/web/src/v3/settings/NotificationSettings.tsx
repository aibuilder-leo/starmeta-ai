import { useEffect, useState } from 'react';
import { api } from '../api';
import { loadNotificationPrefs, notificationSupported, readNotificationPrefs, saveNotificationPrefs, type NotificationPrefs } from '../notifications';
import { Button, Section, Switch } from '../ui';

const labels: Array<[keyof Omit<NotificationPrefs, 'enabled'>, string]> = [
  ['gate', '有高风险操作需要我审批'], ['review', '有成果等我审阅'], ['question', '有问题等我回答'], ['failed', '工作项没有完成'],
];

/** 通知偏好（T20）：默认关闭；开启时向浏览器申请权限。通知只含平台生成的一句话和链接。 */
export function NotificationSettings() {
  const [prefs, setPrefs] = useState(readNotificationPrefs);
  const [permission, setPermission] = useState(() => notificationSupported() ? Notification.permission : 'unsupported');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void loadNotificationPrefs(api.notificationPrefs).then((value) => { if (!cancelled) setPrefs(value); });
    return () => { cancelled = true; };
  }, []);
  const update = (next: NotificationPrefs) => {
    setPrefs(next); saveNotificationPrefs(next); setError(null);
    api.saveNotificationPrefs(next).catch(() => setError('偏好没有保存到账号，只在本浏览器生效。'));
  };
  const enable = async (on: boolean) => {
    if (on && notificationSupported() && Notification.permission === 'default') setPermission(await Notification.requestPermission());
    update({ ...prefs, enabled: on });
  };
  return <Section title="通知">
    <div className="v3-hstack">
      <div className="v3-grow"><p>浏览器通知</p>
        <p className="v3-tiny">{permission === 'unsupported' ? '当前浏览器不支持通知。' : permission === 'denied' ? '浏览器已拒绝通知，请在浏览器设置里允许本站后再开启。'
          : '只在这个浏览器保存偏好；通知只含平台生成的一句话，点击打开对应工作项。'}</p></div>
      {permission !== 'unsupported' && <Switch checked={prefs.enabled && permission === 'granted'} onChange={(on) => void enable(on)} label="浏览器通知" />}
    </div>
    {prefs.enabled && permission === 'granted' && <ul className="v3-rows" aria-label="通知哪些事">
      {labels.map(([id, label]) => <li key={id} className="v3-row"><span className="v3-grow">{label}</span>
        <Switch checked={prefs[id]} onChange={(on) => update({ ...prefs, [id]: on })} label={label} /></li>)}
    </ul>}
    {error && <p className="v3-tiny" role="status">{error}</p>}
    {permission === 'default' && !prefs.enabled && <Button kind="ghost" onClick={() => void enable(true)}>开启浏览器通知</Button>}
  </Section>;
}
