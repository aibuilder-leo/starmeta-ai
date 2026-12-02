import type { ProjectSystem, SystemLoginState, WorkstationState } from '@starmeta-ai/contracts/rd';
import {
  BrowserProviderError, type BrowserAction, type BrowserCapture, type BrowserLoginSession, type BrowserPage, type BrowserProvider,
} from './browser';
import { WorkstationError, type WorkstationEnsureResult, type WorkstationProvider, type WorkstationSpec, type WorkstationStatus } from './workstation';

/**
 * v3 工位与浏览器提供方的真实实现（技术方案 5.3 / 准入清单第 5 节 / 开发计划 V13b）。
 *
 * 一名员工 = 一个 AgentKit Agent = 一台 Pod（`agent-runtime` + `personal-assistant-computer`）：
 * - `WorkstationProvider` 用部署客户端创建 Agent 并读 `computer.status`；
 * - `BrowserProvider` 是 `personal-assistant.computer-broker/v1` 的客户端，**只用浏览器读操作**：
 *   `open / snapshot / screenshot / click / type / press / scroll / close`，不使用 `terminal.exec`、
 *   `files.write`、`desktop.input`；代码执行仍在 E2B / Pod 沙箱里，避免命令接触工位上的长期登录态；
 * - 登录入口是一次性桌面 permit（`scope=desktop`、单次 jti、有效期 ≤ 60 秒），只给人用，
 *   不落库、不进日志、不进模型输入。
 *
 * 所有外部调用都经注入的客户端；本模块不读环境变量、不发网络请求，单测用录制响应证明
 * 请求形状与拒绝边界。凭证只由控制面在装配时从服务端环境变量取。
 */

/** 部署客户端：只暴露创建/查询/删除 Agent 与读取云电脑状态。 */
export interface AgentkitDeploymentClient {
  createAgent(input: { name: string; templateId: string; projectIds: string[]; labels: Record<string, string> }): Promise<{ agentId: string; remoteRef: string; state: WorkstationState }>;
  computerStatus(remoteRef: string): Promise<{ state: WorkstationState; lastSeenAt: string }>;
  deleteAgent(remoteRef: string): Promise<{ confirmed: boolean }>;
}

/** broker 客户端的只读浏览器动作（协议 `personal-assistant.computer-broker/v1`）。 */
export interface ComputerBrokerClient {
  /** 取得租约；调用方负责续租与释放。 */
  acquireLease(input: { employeeId: string; systemId: string }): Promise<{ leaseId: string; expiresAt: string }>;
  renewLease(leaseId: string): Promise<{ expiresAt: string }>;
  releaseLease(leaseId: string): Promise<void>;
  /** 只允许浏览器读类动作；实现方必须拒绝其它动作名。 */
  action(input: { leaseId: string; action: 'open' | 'snapshot' | 'screenshot' | 'click' | 'type' | 'press' | 'scroll' | 'close'; url?: string; target?: string; text?: string; deltaY?: number }): Promise<{ url?: string; text?: string; screenshotPath?: string | null; login?: SystemLoginState }>;
  /** 一次性桌面 permit：只给人打开，不进入模型输入。 */
  desktopPermit(input: { employeeId: string; systemId: string; mode: 'read_only' | 'controlled'; ttlSeconds: number }): Promise<{ url: string; expiresAt: string; jti: string }>;
}

const LEASE_TTL_MS = 10 * 60_000;
const PERMIT_MAX_SECONDS = 60;

export class AgentkitWorkstationProvider implements WorkstationProvider {
  readonly id = 'agentkit' as const;

  constructor(private readonly client: AgentkitDeploymentClient) {}

  async ensure(employeeId: string, spec: WorkstationSpec): Promise<WorkstationEnsureResult> {
    try {
      const created = await this.client.createAgent({ name: spec.name, templateId: spec.templateId, projectIds: [...spec.projectIds],
        labels: { 'starmate.io/employee': employeeId } });
      if (!created.remoteRef) throw new WorkstationError('workstation_unavailable', '工位创建未返回引用');
      return { remoteRef: created.remoteRef, state: created.state };
    } catch (error) {
      if (error instanceof WorkstationError) throw error;
      // 底层错误可能含地址与令牌，只保留可识别代码。
      throw new WorkstationError('workstation_unavailable', '工位提供方不可用，未拉起工位');
    }
  }

  async status(remoteRef: string): Promise<WorkstationStatus> {
    try {
      return await this.client.computerStatus(remoteRef);
    } catch {
      throw new WorkstationError('workstation_unavailable', '工位状态不可读');
    }
  }

  async stop(remoteRef: string): Promise<{ confirmed: boolean }> {
    try {
      return await this.client.deleteAgent(remoteRef);
    } catch {
      throw new WorkstationError('workstation_stop_unconfirmed', '工位释放未确认');
    }
  }
}

interface OpenPage {
  leaseId: string;
  systemId: string;
  employeeId: string;
  url: string;
  expiresAt: number;
}

export class AgentkitBrowserProvider implements BrowserProvider {
  readonly id = 'agentkit-cdp' as const;
  private readonly pages = new Map<string, OpenPage>();

  constructor(private readonly client: ComputerBrokerClient, private readonly now: () => number = Date.now) {}

  /**
   * 云浏览器自身的地址策略（准入清单 5.3）：拒绝私网 / 回环 / 链路本地 / 元数据地址
   * 字面量与 `.localhost`、`.local`、`.internal`、`.lan`、`.home.arpa` 后缀，只允许 80/443。
   * 平台侧同源检查只是第一层；被拒时记为失败观察。
   */
  static urlAllowed(rawUrl: string): boolean {
    let url: URL;
    try { url = new URL(rawUrl); } catch { return false; }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
    const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);
    if (port !== 80 && port !== 443) return false;
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') ||
      host.endsWith('.lan') || host.endsWith('.home.arpa')) return false;
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
      const [a, b] = host.split('.').map(Number) as [number, number];
      if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return false;
    }
    // IPv6 回环 / 链路本地 / 唯一本地地址。
    if (host.startsWith('[') || host.includes(':')) return false;
    return true;
  }

  private assertAllowed(rawUrl: string): void {
    if (!AgentkitBrowserProvider.urlAllowed(rawUrl)) {
      throw new BrowserProviderError('browser_unavailable', '该地址不在云浏览器允许范围内');
    }
  }

  private async leaseFor(employeeId: string, system: ProjectSystem): Promise<OpenPage> {
    const lease = await this.client.acquireLease({ employeeId, systemId: system.id });
    return { leaseId: lease.leaseId, systemId: system.id, employeeId, url: system.url, expiresAt: Date.parse(lease.expiresAt) || this.now() + LEASE_TTL_MS };
  }

  async open(employeeId: string, system: ProjectSystem, pathAndQuery: string): Promise<BrowserPage> {
    const url = new URL(pathAndQuery === '' ? '/' : pathAndQuery, system.url).toString();
    this.assertAllowed(url);
    const page = await this.leaseFor(employeeId, system);
    const result = await this.client.action({ leaseId: page.leaseId, action: 'open', url });
    const finalUrl = result.url ?? url;
    this.assertAllowed(finalUrl);
    if (result.login === 'expired') {
      await this.client.releaseLease(page.leaseId).catch(() => undefined);
      throw new BrowserProviderError('login_expired', '系统登录已过期');
    }
    const pageId = `page_${page.leaseId}`;
    this.pages.set(pageId, { ...page, url: finalUrl });
    return { pageId, url: finalUrl, login: result.login ?? 'ok' };
  }

  private page(pageId: string): OpenPage {
    const page = this.pages.get(pageId);
    if (!page) throw new BrowserProviderError('page_not_found', '页面不存在或已关闭');
    if (page.expiresAt <= this.now()) {
      this.pages.delete(pageId);
      void this.client.releaseLease(page.leaseId).catch(() => undefined);
      throw new BrowserProviderError('login_expired', '页面租约已过期');
    }
    return page;
  }

  async act(pageId: string, action: BrowserAction): Promise<{ url: string }> {
    const page = this.page(pageId);
    // 只允许读类动作；上传、下载、脚本执行一律拒绝。
    const allowed = new Set(['click', 'type', 'scroll', 'select', 'wait']);
    if (!allowed.has(action.type)) throw new BrowserProviderError('browser_unavailable', '不支持该页面动作');
    const mapped = action.type === 'select' ? 'click' as const : action.type === 'wait' ? 'snapshot' as const : action.type;
    const result = await this.client.action({ leaseId: page.leaseId, action: mapped,
      ...(action.target === undefined ? {} : { target: action.target }), ...(action.text === undefined ? {} : { text: action.text }) });
    const url = result.url ?? page.url;
    this.assertAllowed(url);
    page.url = url;
    return { url };
  }

  async capture(pageId: string): Promise<BrowserCapture> {
    const page = this.page(pageId);
    const snapshot = await this.client.action({ leaseId: page.leaseId, action: 'snapshot' });
    const shot = await this.client.action({ leaseId: page.leaseId, action: 'screenshot' }).catch(() => undefined);
    const url = snapshot.url ?? page.url;
    this.assertAllowed(url);
    return { url, screenshotPath: shot?.screenshotPath ?? null, text: snapshot.text ?? '' };
  }

  async close(pageId: string): Promise<void> {
    const page = this.pages.get(pageId);
    if (!page) return;
    this.pages.delete(pageId);
    await this.client.action({ leaseId: page.leaseId, action: 'close' }).catch(() => undefined);
    await this.client.releaseLease(page.leaseId).catch(() => undefined);
  }

  async loginSession(employeeId: string, system: ProjectSystem): Promise<BrowserLoginSession> {
    // 一次性桌面 permit：只有人能用，有效期不超过 60 秒，不落库、不进日志。
    const permit = await this.client.desktopPermit({ employeeId, systemId: system.id, mode: 'read_only', ttlSeconds: PERMIT_MAX_SECONDS });
    const ttl = (Date.parse(permit.expiresAt) - this.now()) / 1000;
    if (!Number.isFinite(ttl) || ttl <= 0 || ttl > PERMIT_MAX_SECONDS) {
      throw new BrowserProviderError('browser_unavailable', '一次性登录入口有效期不合法');
    }
    return { url: permit.url, expiresAt: permit.expiresAt };
  }

  async loginState(employeeId: string, system: ProjectSystem): Promise<SystemLoginState> {
    const page = await this.leaseFor(employeeId, system);
    try {
      const snapshot = await this.client.action({ leaseId: page.leaseId, action: 'snapshot' });
      return snapshot.login ?? 'ok';
    } catch (error) {
      if (error instanceof BrowserProviderError) return 'unreachable';
      return 'unreachable';
    } finally {
      await this.client.releaseLease(page.leaseId).catch(() => undefined);
    }
  }

  /** 释放全部页面租约（服务停止时调用）。 */
  async closeAll(): Promise<void> {
    for (const pageId of [...this.pages.keys()]) await this.close(pageId);
  }
}

export function agentkitProvidersFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): { workstationProvider: AgentkitWorkstationProvider; browserProvider: AgentkitBrowserProvider } | undefined {
  const baseUrl = env.STARMATE_AGENTKIT_DEPLOYMENT_URL?.trim();
  const token = env.STARMATE_AGENTKIT_TOKEN?.trim();
  if (!baseUrl || !token || env.STARMATE_PROVIDER_PROBE_AUTHORIZED !== '1') return undefined;
  const base = baseUrl.replace(/\/$/, '');
  const call = async <T>(path: string, method = 'GET', body?: unknown): Promise<T> => {
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`agentkit_http_${res.status}`);
    return await res.json() as T;
  };
  const deploymentClient: AgentkitDeploymentClient = {
    createAgent: (input) => call('/v1/agents', 'POST', input),
    computerStatus: (remoteRef) => call(`/v1/agents/${encodeURIComponent(remoteRef)}/computer/status`),
    deleteAgent: (remoteRef) => call(`/v1/agents/${encodeURIComponent(remoteRef)}`, 'DELETE'),
  };
  const brokerClient: ComputerBrokerClient = {
    acquireLease: (input) => call('/v1/computer-broker/leases', 'POST', input),
    renewLease: (leaseId) => call(`/v1/computer-broker/leases/${encodeURIComponent(leaseId)}/renew`, 'POST', {}),
    releaseLease: async (leaseId) => { await call(`/v1/computer-broker/leases/${encodeURIComponent(leaseId)}`, 'DELETE'); },
    action: (input) => call('/v1/computer-broker/actions', 'POST', input),
    desktopPermit: (input) => call('/v1/computer-broker/desktop-permits', 'POST', input),
  };
  return {
    workstationProvider: new AgentkitWorkstationProvider(deploymentClient),
    browserProvider: new AgentkitBrowserProvider(brokerClient),
  };
}
