/** 启动前的访问边界校验：只有回环地址可以沿用本地开发令牌。 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const DEV_TOKEN = 'dev-session';
export const MIN_SERVICE_TOKEN_LENGTH = 32;

export class StartupGuardError extends Error {}

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase()) || /^127\.\d+\.\d+\.\d+$/.test(host.trim());
}

/** 非企业模式下的服务令牌：非回环监听必须显式配置足够长的随机令牌。 */
export function serviceTokenFromEnv(env: NodeJS.ProcessEnv, host: string, writableP1: boolean): string {
  const configured = env.STARMATE_DEV_SESSION || env.STARMATE_AUTH_TOKEN || '';
  if (writableP1 || isLoopbackHost(host)) return configured || DEV_TOKEN;
  if (!configured || configured === DEV_TOKEN || configured.length < MIN_SERVICE_TOKEN_LENGTH) {
    throw new StartupGuardError(`监听 ${host} 时必须用 STARMATE_AUTH_TOKEN 配置至少 ${MIN_SERVICE_TOKEN_LENGTH} 个字符的随机服务令牌，拒绝启动`);
  }
  return configured;
}

/** 允许跨源调用的来源：回环地址上的本地开发页面，以及部署方显式登记的来源。 */
export function allowedOriginsFromEnv(env: NodeJS.ProcessEnv): string[] {
  return (env.STARMATE_ALLOWED_ORIGINS ?? '').split(',').map((item) => item.trim()).filter(Boolean).map((item) => {
    const url = new URL(item);
    if (url.origin !== item.replace(/\/$/, '')) throw new StartupGuardError('STARMATE_ALLOWED_ORIGINS 只接受不带路径的来源，例如 https://rd.example.com');
    return url.origin;
  });
}

export function corsOriginAllowed(origin: string | undefined, allowed: readonly string[]): origin is string {
  if (!origin) return false;
  if (allowed.includes(origin)) return true;
  try {
    const url = new URL(origin);
    return (url.protocol === 'http:' || url.protocol === 'https:') && isLoopbackHost(url.hostname.replace(/^\[|\]$/g, ''));
  } catch {
    return false;
  }
}
