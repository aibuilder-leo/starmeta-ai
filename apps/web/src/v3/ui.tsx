import { Component, type ComponentProps, type CSSProperties, type ErrorInfo, type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import type { Tone } from './status';

export function Button({ children, onClick, kind = 'default', danger = false, disabled = false, type = 'button', testId, title }: {
  children: ReactNode; onClick?: () => void; kind?: 'default' | 'primary' | 'ghost'; danger?: boolean;
  disabled?: boolean; type?: 'button' | 'submit'; testId?: string; title?: string;
}) {
  return (
    <button type={type} className={`v3-btn v3-btn-${kind}${danger ? ' v3-btn-danger' : ''}`} onClick={onClick} disabled={disabled} data-testid={testId} title={title}>
      {children}
    </button>
  );
}

export function InlineError({ message, onRetry, onDismiss }: {
  message: string | null; onRetry?: (() => void) | undefined; onDismiss: () => void;
}) {
  if (message === null) return null;
  return <div className="v3-error" role="alert">
    <span>{message}</span>
    {onRetry && <Button kind="ghost" onClick={onRetry}>重试</Button>}
    <Button kind="ghost" onClick={onDismiss}>关闭</Button>
  </div>;
}

export function useAction(fallback = '操作失败') {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const clear = useCallback(() => setError(null), []);
  async function run(operation: () => Promise<unknown>, onSuccess?: () => void): Promise<boolean> {
    if (pending.current) return false;
    pending.current = true;
    setBusy(true);
    try {
      await operation();
      clear();
      onSuccess?.();
      return true;
    } catch (problem) {
      setError(problem instanceof Error && problem.message ? problem.message : fallback);
      return false;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return { run, busy, error, clear };
}

export function ActionButton({ action, fallback, disabled, children, ...props }: Omit<ComponentProps<typeof Button>, 'onClick' | 'type'> & {
  action: () => Promise<unknown>; fallback?: string;
}) {
  const { run, busy, error, clear } = useAction(fallback);
  const execute = () => { void run(action); };
  return <>
    <Button {...props} disabled={disabled || busy} onClick={execute}>{children}</Button>
    <InlineError message={error} onRetry={disabled || busy ? undefined : execute} onDismiss={clear} />
  </>;
}

export function IconButton({ label, children, onClick }: { label: string; children: ReactNode; onClick?: () => void }) {
  return <button type="button" className="v3-icon-btn" aria-label={label} title={label} onClick={onClick}>{children}</button>;
}

export function Dot({ tone }: { tone: Tone }) {
  return <span className={`v3-dot v3-tone-${tone}`} aria-hidden="true" />;
}

export function Chip({ tone = 'muted', children }: { tone?: 'muted' | 'run' | 'ok' | 'warn' | 'err'; children: ReactNode }) {
  return <span className={`v3-chip v3-chip-${tone}`}>{children}</span>;
}

export function Avatar({ name, color, id, size = 'sm', muted = false }: { name: string; color?: string | null; id?: string; size?: 'sm' | 'md' | 'lg'; muted?: boolean }) {
  const colors = ['#6475a6', '#728b79', '#a28369', '#8b7c9d', '#668a8d', '#8a6d8f'];
  const index = Array.from(id ?? name).reduce((hash, char) => (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0, 0) % colors.length;
  return (
    <span className={`v3-avatar v3-avatar-${size}${muted ? ' v3-avatar-muted' : ''}`} style={{ '--avatar': color ?? colors[index] } as CSSProperties} aria-hidden="true">
      {Array.from(name).slice(-1)[0] ?? '员'}
    </span>
  );
}

export function Status({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className="v3-status"><Dot tone={tone} />{children}</span>;
}

export function Tabs<T extends string>({ tabs, value, onChange, testIdPrefix }: { tabs: Array<{ id: T; label: string }>; value: T; onChange: (id: T) => void; testIdPrefix?: string }) {
  return (
    <div className="v3-tabs" role="tablist">
      {tabs.map((tab) => (
        <button key={tab.id} type="button" role="tab" aria-selected={value === tab.id} tabIndex={value === tab.id ? 0 : -1}
          className={`v3-tab${value === tab.id ? ' v3-tab-active' : ''}`}
          data-testid={testIdPrefix ? `${testIdPrefix}-${tab.id}` : undefined} onClick={() => onChange(tab.id)}
          onKeyDown={(event) => {
            const index = tabs.indexOf(tab);
            let next: number;
            switch (event.key) {
              case 'ArrowLeft': next = (index + tabs.length - 1) % tabs.length; break;
              case 'ArrowRight': next = (index + 1) % tabs.length; break;
              case 'Home': next = 0; break;
              case 'End': next = tabs.length - 1; break;
              default: return;
            }
            event.preventDefault();
            event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role=tab]')[next]?.focus();
            onChange(tabs[next]!.id);
          }}>{tab.label}</button>
      ))}
    </div>
  );
}

export function Segmented<T extends string>({ options, value, onChange, testId }: { options: Array<{ id: T; label: string }>; value: T; onChange: (id: T) => void; testId?: string }) {
  return (
    <div className="v3-segmented" data-testid={testId}>
      {options.map((option) => (
        <button key={option.id} type="button" aria-pressed={value === option.id} className={`v3-segment${value === option.id ? ' v3-segment-active' : ''}`}
          data-testid={testId ? `${testId}-${option.id}` : undefined} onClick={() => onChange(option.id)}>{option.label}</button>
      ))}
    </div>
  );
}

export function Switch({ checked, onChange, label }: { checked: boolean; onChange: (checked: boolean) => void; label: string }) {
  return <button type="button" role="switch" aria-checked={checked} aria-label={label} className={`v3-switch${checked ? ' v3-switch-on' : ''}`} onClick={() => onChange(!checked)}><span /></button>;
}

export function Dialog({ open, title, children, onClose, testId, size = 'sm' }: { open: boolean; title: string; children: ReactNode; onClose: () => void; testId?: string; size?: 'sm' | 'md' | 'lg' }) {
  const ref = useRef<HTMLDialogElement | null>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!open || !dialog) return;
    const trigger = document.activeElement;
    dialog.showModal();
    dialog.querySelector<HTMLElement>('input:not([type="hidden"]):enabled, textarea:enabled, select:enabled')?.focus();
    return () => {
      dialog.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [open]);
  if (!open) return null;
  return (
    <dialog ref={ref} className={`v3-dialog v3-dialog-${size}`} aria-label={title} data-testid={testId}
      onCancel={(event) => { event.preventDefault(); event.stopPropagation(); onClose(); }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
        if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) onClose();
      }}>
        <div className="v3-dialog-head"><strong>{title}</strong><IconButton label="关闭" onClick={onClose}>×</IconButton></div>
        {children}
    </dialog>
  );
}

export class ErrorBoundary extends Component<{ resetKey: string; onReset?: () => void; children: ReactNode }, { error: Error | null }> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Error details stay visible in the fallback boundary without crashing the shell.
  }

  override componentDidUpdate(prevProps: { resetKey: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  override render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="v3-page">
        <div className="v3-card v3-error-boundary" role="alert" data-testid="error-boundary">
          <h2>页面渲染出现异常</h2>
          <p className="v3-muted">当前视图遇到未预期错误，侧栏导航和其余页面仍可正常使用。</p>
          <div className="v3-hstack">
            <Button kind="primary" onClick={() => { this.setState({ error: null }); this.props.onReset?.(); }}>重试当前页</Button>
            <Button onClick={() => { this.setState({ error: null }); location.hash = '#/v3/desk'; }}>回到工作台</Button>
          </div>
        </div>
      </div>
    );
  }
}

export function Toast({ message }: { message: string | null }) {
  const [dialog, setDialog] = useState<HTMLDialogElement | null>(null);
  useLayoutEffect(() => {
    setDialog(message ? document.querySelector<HTMLDialogElement>('.v3-dialog:modal') : null);
  }, [message]);
  if (!message) return null;
  const notification = <div className="v3-toast" role="status">{message}</div>;
  return dialog?.open ? createPortal(notification, dialog) : notification;
}

export type ListState = 'loading' | 'failed' | 'empty' | 'ready';

/** 三态互不混淆：读取中只显示灰条，失败只显示红字 + 重试，空只显示空态文案。 */
export function ListShell({ state, error, onRetry, empty, children, testId }: {
  state: ListState; error?: string; onRetry?: () => void; empty?: ReactNode; children: ReactNode; testId?: string;
}) {
  if (state === 'loading') return <div className="v3-skeleton" data-testid={testId ? `${testId}-loading` : undefined} aria-busy="true"><span /><span /><span /></div>;
  if (state === 'failed') return <div className="v3-error" role="alert" data-testid={testId ? `${testId}-failed` : undefined}>读取失败：{error ?? '请求失败'} {onRetry && <Button kind="ghost" onClick={onRetry}>{'重试'}</Button>}</div>;
  if (state === 'empty') return <div className="v3-empty" data-testid={testId ? `${testId}-empty` : undefined}>{empty}</div>;
  return <>{children}</>;
}

export function Section({ title, children, actions }: { title: string; children: ReactNode; actions?: ReactNode }) {
  return <section className="v3-section"><div className="v3-section-head"><h3>{title}</h3>{actions}</div>{children}</section>;
}

export function Metric({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return <div className="v3-metric"><div className="v3-metric-value">{value}</div><div className="v3-metric-label">{label}</div>{hint && <div className="v3-metric-hint">{hint}</div>}</div>;
}

export function DefinitionList({ items }: { items: Array<{ label: string; value: ReactNode }> }) {
  return <dl className="v3-dl">{items.map((item) => <div key={item.label} className="v3-dl-row"><dt>{item.label}</dt><dd>{item.value}</dd></div>)}</dl>;
}

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const localTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' });
const clockListeners = new Set<() => void>();
let clockTime = Date.now();
let clockTimer: number | undefined;
const getClockTime = () => clockTime;

function subscribeToClock(listener: () => void) {
  clockListeners.add(listener);
  if (clockTimer === undefined) {
    clockTime = Date.now();
    clockTimer = window.setInterval(() => {
      clockTime = Date.now();
      clockListeners.forEach((notify) => notify());
    }, minute);
  }
  return () => {
    clockListeners.delete(listener);
    if (clockListeners.size === 0) {
      window.clearInterval(clockTimer);
      clockTimer = undefined;
    }
  };
}

function formatTime(date: Date, now: number) {
  const age = now - date.getTime();
  if (age < minute) return '刚刚';
  if (age < hour) return `${Math.floor(age / minute)} 分钟前`;
  if (age < day) return `${Math.floor(age / hour)} 小时前`;
  if (age <= 7 * day) return `${Math.floor(age / day)} 天前`;
  const year = date.getFullYear();
  const monthDay = `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
  return year === new Date(now).getFullYear() ? monthDay : `${year} 年 ${monthDay}`;
}

/** 相对时间；悬停显示完整时间。 */
/** 共享的分钟时钟，相对时间与等待时长用它刷新。 */
export function useNow(): number {
  return useSyncExternalStore(subscribeToClock, getClockTime);
}

/** “已等 12 分钟 / 3 小时 / 2 天”。 */
export function waitText(since: string, now: number): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(since)) / 60_000));
  if (minutes < 1) return '刚开始等待';
  if (minutes < 60) return `已等 ${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `已等 ${hours} 小时` : `已等 ${Math.floor(hours / 24)} 天`;
}

export function Time({ value }: { value: string | null | undefined }) {
  const now = useSyncExternalStore(subscribeToClock, getClockTime);
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return <span className="v3-muted">—</span>;
  return <time className="v3-time" title={localTime.format(date)} dateTime={value ?? undefined}>{formatTime(date, now)}</time>;
}

export function useToast(): [string | null, (message: string) => void] {
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(null), 2200);
    return () => clearTimeout(timer);
  }, [message]);
  return [message, setMessage];
}
