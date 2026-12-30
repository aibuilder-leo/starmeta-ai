import { useEffect, useRef, useState, type FormEvent } from 'react';
import type {
  CheckoutProgress,
  ConnectorChallenge,
  ConnectorProvider,
  ConnectorsView,
  MyConnector,
  GalaxyScope,
  ProjectDelegations,
} from '@starmeta-ai/contracts/rd';
import { browserRequestId } from '../../../browser-request-id';
import { rd } from '../../http';
import { adminLink } from '../route';
import { GitHubConnect } from './GitHubConnect';
import './connectors.css';

const labels = { github: 'GitHub', ezone: 'EzOne', galaxy: 'Galaxy' };
const mine = '/api/me/connectors';
const accountLink = adminLink('settings', 'connectors');
const tips = {
  github: '检出仓库，按授权订阅 Issue、推送分支或创建 PR。',
  ezone: '用个人 Key 自动识别企业和 Git 账号，可接入多个仓库。',
  galaxy: '连接后，在项目「连接」里选择要同步的问题范围。默认不自动接单。',
};
const field = (data: FormData, key: string) => String(data.get(key) ?? '').trim();
const scopeOf = (data: FormData): GalaxyScope => ({
  spaceId: Number(data.get('spaceId')),
  project: field(data, 'project'),
  requirement: field(data, 'requirement'),
  processorId: Number(data.get('processorId')),
  assignee: field(data, 'assignee'),
});
function Scope({ scope }: { scope?: GalaxyScope }) {
  return (
    <div className="cx-fields">
      {(
        [
          ['spaceId', '空间编号'],
          ['project', '项目编号'],
          ['requirement', '需求编号'],
          ['processorId', '经办人编号'],
          ['assignee', '经办人账号'],
        ] as const
      ).map(([key, label]) => (
        <label key={key}>
          {label}
          <input
            required
            name={key}
            defaultValue={scope?.[key]}
            pattern={key === 'assignee' ? undefined : '[1-9][0-9]*'}
          />
        </label>
      ))}
    </div>
  );
}

const phases = {
  checking: '正在核验 GitHub 权限和分支',
  downloading: '正在下载完整分支历史',
  retrying: '连接中断，正在重新连接 GitHub',
  cached: '正在从本地缓存检出',
  verifying: '正在核对提交和访问权限',
};
function useConnections(refresh: () => void, id?: string) {
  const [user, setUser] = useState<ConnectorsView>();
  const [project, setProject] = useState<ProjectDelegations>();
  const onRefresh = useRef(refresh);
  useEffect(() => {
    onRefresh.current = refresh;
  }, [refresh]);
  const [checkout, setCheckout] = useState<CheckoutProgress>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (id) return;
    const url = new URL(location.href);
    const result = url.searchParams.get('github-connection');
    if (!result) return;
    url.searchParams.delete('github-connection');
    history.replaceState(history.state, '', url.href);
    if (result === 'failed') setError('GitHub 授权未完成。请检查账号和应用权限，重新连接。');
  }, [id]);
  const path = id ? '/api/projects/' + encodeURIComponent(id) + '/delegations' : mine;
  const requestKey = useRef<{ body: string; key: string } | undefined>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    void Promise.all([rd<ConnectorsView>(mine, { signal }), id ? rd<ProjectDelegations>(path, { signal }) : undefined])
      .then(([account, details]) => {
        if (!signal.aborted) {
          setUser(account);
          if (!id && account.checkout) setCheckout(account.checkout);
          setProject(details);
        }
      })
      .catch((e) => {
        if (!signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [tick, path]);
  useEffect(() => {
    if (!checkout) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const status = await rd<{ project?: { id: string }; checkout?: CheckoutProgress }>(
          mine + '?checkout=' + encodeURIComponent(checkout.key),
          { signal: controller.signal }
        );
        if (controller.signal.aborted) return;
        if (status.checkout) return setCheckout(status.checkout);
        setCheckout(undefined);
        if (status.project) {
          requestKey.current = undefined;
          onRefresh.current();
          location.hash = adminLink('project', 'links', status.project.id);
        }
      } catch (e) {
        if (controller.signal.aborted) return;
        setCheckout(undefined);
        requestKey.current = undefined;
        setError(e instanceof Error ? e.message : '请刷新查看检出状态');
      }
    }, 2000);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [checkout]);
  async function send(body: Record<string, unknown>, text: string, finish?: () => void) {
    if (busy) return;
    setError('');
    setMessage('');
    setBusy(true);
    try {
      let key = browserRequestId();
      if (body.action === 'create') {
        const payload = JSON.stringify(body);
        if (requestKey.current?.body === payload) key = requestKey.current.key;
        requestKey.current = { body: payload, key };
      }
      if (body.action === 'bind' && location.protocol !== 'https:') {
        if (!user?.sealedBinding) throw new Error('当前入口未开启加密提交');
        const { sealBinding } = await import('./credential-box');
        const info = await rd<ConnectorChallenge>(path, {
          method: 'POST',
          body: { action: 'prepare' },
          idempotencyKey: browserRequestId(),
        });
        body = sealBinding(body, info);
      }
      const result = await rd<{
        checkout?: CheckoutProgress;
        account?: string;
        count?: number;
        project?: { id: string };
      }>(path, {
        method: 'POST',
        body,
        idempotencyKey: key,
      });
      if (result.checkout) {
        setCheckout(result.checkout);
        finish?.();
        return;
      }
      requestKey.current = undefined;
      setMessage(
        text +
          (result.account ? ' · ' + result.account : '') +
          (result.count !== undefined ? ' · 范围内 ' + result.count + ' 条问题' : '')
      );
      finish?.();
      if (body.action !== 'test' && body.action !== 'verify') refresh();
      if (result.project) location.hash = adminLink('project', 'links', result.project.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : '连接操作失败');
    } finally {
      setBusy(false);
      setTick((v) => v + 1);
    }
  }
  const notice = (
    <>
      {error && (
        <p role="alert" className="cx-error">
          {error}
        </p>
      )}
      {message && (
        <p role="status" className="tip">
          {message}
        </p>
      )}
      {checkout && (
        <p role="status" className="tip">
          {phases[checkout.phase]}。可离开此页，稍后回到「我的连接器」查看进度。
        </p>
      )}
      {(busy || (!user && !error)) && <p role="status">正在核对连接和权限…</p>}
    </>
  );
  return {
    user,
    project,
    send,
    busy,
    notice,
    checkout,
    connected: () => {
      setTick((v) => v + 1);
      setError('');
      setMessage('GitHub 已连接');
      refresh();
    },
  };
}

type CardForm = 'bind' | 'create' | 'remove';
type Send = ReturnType<typeof useConnections>['send'];
function ConnectorCard({
  item,
  form,
  setForm,
  connected,
  canBind,
  send,
  busy,
  checking,
}: {
  item: MyConnector;
  form?: CardForm;
  setForm: (next?: CardForm) => void;
  connected: () => void;
  canBind: boolean;
  checking: boolean;
  send: Send;
  busy: boolean;
}) {
  const { provider, bound, importReady } = item;
  const githubLogin = item.githubLogin === 'web' && location.protocol !== 'https:' ? undefined : item.githubLogin;
  const name = labels[provider];
  const version = bound?.version ?? null;
  const act = (action: string, extra: Record<string, unknown>, text: string) =>
    void send({ action, provider, version, ...extra }, text, () => setForm(undefined));
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    if (form === 'create') {
      act(
        'create',
        {
          ...(provider === 'github' ? { background: true } : {}),
          repository: field(data, 'repository'),
          name: field(data, 'name') || undefined,
          baseBranch: field(data, 'branch') || undefined,
        },
        '项目已接入'
      );
    } else {
      const secret = { provider, token: field(data, 'secret') };
      (event.currentTarget.elements.namedItem('secret') as HTMLInputElement).value = '';
      void send({ action: 'bind', secret, version }, name + ' 已连接', () => setForm(undefined));
    }
  };
  return (
    <section className="admin-card cx-card" aria-label={name}>
      <div className="cx-title">
        <div>
          <b>{name}</b>
          <span className="tiny cx-origin">{item.origin}</span>
        </div>
        <span className={'chip' + (bound && !bound.reauthorize ? ' ok' : '')}>
          {bound?.reauthorize ? '需重新连接' : bound ? '已连接' : '未连接'}
        </span>
      </div>
      <p>{tips[provider]}</p>
      {bound && (
        <div>
          <b>{bound.account}</b>
          {bound.oauth && ' · GitHub 授权'} · 上次验证 {new Date(bound.verifiedAt).toLocaleString()}
          <p className="tiny">{bound.projects.length ? '已授权给 ' + bound.projects.join('、') : '尚未委托任何项目'}</p>
        </div>
      )}
      <fieldset disabled={busy}>
        {!form && (
          <div className="acts">
            {githubLogin && <GitHubConnect key={version} flow={githubLogin} version={version} connected={connected} />}
            {bound && !bound.reauthorize && provider !== 'galaxy' && (
              <button className="btn sm ink" disabled={checking} onClick={() => setForm('create')}>
                接入项目
              </button>
            )}
            {bound && (
              <button className="btn sm" onClick={() => act('test', {}, name + ' 连接正常')}>
                测试连接
              </button>
            )}
            {canBind && (
              <button className={'btn sm' + (!bound && !githubLogin ? ' ink' : '')} onClick={() => setForm('bind')}>
                {githubLogin
                  ? '改用个人 Token'
                  : bound
                    ? '更换凭据'
                    : provider === 'github'
                      ? '使用个人 Token'
                      : '连接 ' + name}
              </button>
            )}
            {importReady && (
              <button
                className="btn sm"
                onClick={() => {
                  if (!bound || confirm('导入会撤销原有项目委托，确认继续？')) act('import', {}, name + ' 已安全导入');
                }}
              >
                导入本人凭据
              </button>
            )}
            {bound && (
              <button className="btn sm" onClick={() => setForm('remove')}>
                解绑
              </button>
            )}
            {!githubLogin && provider === 'github' && !bound && (
              <span className="tiny">当前入口未启用 GitHub 跳转授权。</span>
            )}
            {!githubLogin && !canBind && !importReady && !bound && <span className="tiny">等待本人安全导入</span>}
          </div>
        )}
        {form === 'remove' && (
          <>
            <p>解绑将撤销相关项目委托并停止同步。已分享的项目记录会保留。</p>
            <div className="acts">
              <button className="btn sm" onClick={() => setForm(undefined)}>
                取消
              </button>
              <button className="btn sm ink" onClick={() => act('remove', {}, name + ' 已解绑')}>
                确认解绑
              </button>
            </div>
          </>
        )}
        {(form === 'bind' || form === 'create') && (
          <form onSubmit={submit} autoComplete="off">
            {form === 'bind' ? (
              <>
                <label>
                  {name} 个人 {provider === 'github' ? 'Token' : 'Key'}
                  <input type="password" autoComplete="new-password" required name="secret" maxLength={4096} />
                </label>
                <div className="tiny">
                  {bound
                    ? '更换后原有委托将全部撤销，需重新授权。'
                    : '验证成功后加密保存，其他项目可复用。只授予所需的最小权限。'}
                </div>
              </>
            ) : (
              <>
                {provider === 'github' && (
                  <p className="tiny">完整检出最长 600 秒。网络中断时自动重试，已缓存的提交可直接复用。</p>
                )}
                <label>
                  HTTPS 克隆地址或完整仓库路径
                  <input
                    name="repository"
                    required
                    placeholder={provider === 'github' ? '组织名/仓库名' : '企业标识/目录/仓库名'}
                  />
                </label>
                <div className="cx-fields">
                  <label>
                    项目名称（可选）
                    <input name="name" maxLength={80} />
                  </label>
                  <label>
                    基线分支（可选）
                    <input name="branch" placeholder="默认分支" />
                  </label>
                </div>
                <div className="tiny">本次仅检出仓库，完成后在项目「连接」中授权星伴。</div>
              </>
            )}
            <div className="acts">
              <button type="button" className="btn sm" onClick={() => setForm(undefined)}>
                取消
              </button>
              <button className="btn sm ink">{form === 'bind' ? '验证并保存' : '检出并创建项目'}</button>
            </div>
          </form>
        )}
      </fieldset>
    </section>
  );
}

export function MyConnectors({ refresh }: { refresh: () => void }) {
  const { user, notice, busy, send, checkout, connected } = useConnections(refresh);
  const [editing, setEditing] = useState<{ provider: ConnectorProvider; form: CardForm }>();
  const secure = !!user?.secure && location.protocol === 'https:';
  const canBind = secure || (!!user?.sealedBinding && !!globalThis.crypto?.getRandomValues);
  return (
    <>
      {user && !secure && canBind && (
        <div className="tip">
          仅在可信内网操作。凭据在浏览器加密后提交，HTTP 页面本身仍可能被篡改。保存后只能更换，不能查看原文。
        </div>
      )}
      {user && !canBind && <div className="tip">当前入口未开放手动填写密钥，请使用平台授权或导入本人凭据。</div>}
      {notice}
      {user?.connectors.map((item) => (
        <ConnectorCard
          key={item.provider}
          item={item}
          form={editing?.provider === item.provider ? editing.form : undefined}
          setForm={(form) => setEditing(form ? { provider: item.provider, form } : undefined)}
          connected={connected}
          canBind={canBind}
          send={send}
          busy={busy}
          checking={item.provider === 'github' && !!checkout}
        />
      ))}
    </>
  );
}

export function Delegations({ id, canManage, refresh }: { id: string; canManage: boolean; refresh: () => void }) {
  const { user, project, notice, busy, send } = useConnections(refresh, id);
  const [form, setForm] = useState<ConnectorProvider>();
  const repo = project?.repository;
  const selected = (provider: ConnectorProvider) => user?.connectors.find((c) => c.provider === provider)?.bound;
  const grant = (provider: ConnectorProvider) => project?.grants.find((g) => g.provider === provider);
  function panel(provider: ConnectorProvider) {
    const bound = selected(provider),
      current = grant(provider),
      galaxy = provider === 'galaxy';
    const close = () => setForm(undefined);
    const submit = (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const paths = field(data, 'paths')
        .split(/[，,\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const command = galaxy
        ? {
            action: 'galaxy',
            scope: scopeOf(data),
            repairPaths: paths.length ? paths : undefined,
            review: data.has('publish'),
          }
        : { action: 'repository', publish: data.has('publish') };
      void send(
        { ...command, credential: bound?.version, version: current?.version ?? null, days: Number(data.get('days')) },
        '项目委托已生效',
        close
      );
    };
    return (
      <section className="admin-card cx-card" key={provider}>
        <div className="cx-title">
          <b>
            {labels[provider]}
            {galaxy ? ' 接单来源' : ' 仓库授权'}
          </b>
          <span className={'chip' + (current ? ' ok' : '')}>{current ? '已授权' : '未授权'}</span>
        </div>
        {!galaxy && (
          <p>
            {repo?.name} · {repo?.base}
          </p>
        )}
        {current && (
          <>
            <p>
              {current.owner} 委托 · {current.publish ? '允许提交评审' : '只读'} ·{' '}
              {new Date(current.expiresAt).toLocaleString()} 到期
            </p>
            {current.scope && (
              <p>
                项目 {current.scope.project} · 需求 {current.scope.requirement} · 经办人 {current.scope.assignee}
              </p>
            )}
          </>
        )}
        <fieldset disabled={busy}>
          {form === provider && bound && canManage ? (
            <form onSubmit={submit}>
              <p>
                使用本人账号 <b>{bound.account}</b>。
                {galaxy
                  ? '保存后到「主动接单」设置规则，默认不自动派活。'
                  : '允许星伴为项目成员的任务和已开启的自动化读取此仓库。'}
              </p>
              {galaxy && (
                <>
                  <Scope scope={current?.scope ?? bound.scope} />
                  <label>
                    可修复路径（可选，逗号分隔）
                    <input
                      name="paths"
                      placeholder="src/**, tests/**"
                      defaultValue={current?.repairPaths?.join(', ')}
                    />
                  </label>
                </>
              )}
              <label>
                授权期限（天）
                <input type="number" name="days" min={1} max={90} defaultValue={7} required />
              </label>
              {(!galaxy || (repo?.provider === 'ezone' && grant('ezone')?.publish)) && (
                <label className="cx-check">
                  <input type="checkbox" name="publish" />
                  {provider === 'github'
                    ? '允许星伴推送任务分支并创建 PR'
                    : '允许星伴推送 Galaxy 修复分支并提交 EzOne 评审'}
                  ，不自动合并
                </label>
              )}
              {current && !galaxy && <p>重新授权会停用现有的自动接收和关联接单规则。</p>}
              <div className="acts">
                <button type="button" className="btn sm" onClick={close}>
                  取消
                </button>
                <button className="btn sm ink">确认委托</button>
              </div>
            </form>
          ) : (
            <div className="acts">
              {!galaxy && bound && (
                <button className="btn sm" onClick={() => void send({ action: 'verify' }, '本人已通过仓库权限核验')}>
                  核验我的仓库权限
                </button>
              )}
              {bound && canManage && (
                <button className="btn sm ink" onClick={() => setForm(provider)}>
                  {current ? '重新授权' : '授权星伴'}
                </button>
              )}
              {!bound && (
                <a className="btn sm" href={accountLink}>
                  去绑定我的 {labels[provider]}
                </a>
              )}
              {current && canManage && (
                <button
                  className="btn sm"
                  onClick={() => {
                    if (confirm('撤销会停止该连接及依赖它的自动化，确认继续？'))
                      void send({ action: 'revoke', provider, version: current.version }, '已撤销委托', close);
                  }}
                >
                  撤销授权
                </button>
              )}
              {current && galaxy && canManage && (
                <a className="btn sm" href={adminLink('project', 'intake', id)}>
                  主动接单
                </a>
              )}
            </div>
          )}
        </fieldset>
      </section>
    );
  }
  return (
    <div className="cx-stack">
      {notice}
      {project && user && (
        <>
          {repo && panel(repo.provider)}
          {!project.intakeManaged &&
            canManage &&
            user.connectors.some((c) => c.provider === 'galaxy') &&
            panel('galaxy')}
          {canManage && (
            <a className="btn sm" href={adminLink('project', 'members', id)}>
              分享项目
            </a>
          )}
        </>
      )}
    </div>
  );
}
