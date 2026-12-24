import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
import { ErrorCodes, KstaffDay, KstaffEmployeeCode, KstaffRecordId, KstaffUpload, RdError } from '@starmeta-ai/contracts/rd';
import { KstaffBindings } from './kstaff-reports';
import { MinuteLimit, RateLimited } from './limits';

const recordId = z.union([z.int().positive(), KstaffRecordId]).transform(String);
const queued = z.object({ record_id: recordId, employee_code: KstaffEmployeeCode.optional(), status: z.literal('pending') });
const receipt = queued.extend({ status: z.enum(['pending', 'success', 'failed']), record_id: recordId.optional() });
const unavailable = () => new RdError(ErrorCodes.not_ready, 'KStaff 回执无法核实，请先核对平台记录，避免重复上报。');

export function kstaffClient(env: NodeJS.ProcessEnv, send = fetch, delay: (ms: number) => Promise<void> = wait) {
  const token = env.KSTAFF_REPORT_TOKEN?.trim();
  const badConfig = () => new Error('请核对 KStaff HTTPS 地址和专用上报凭证');
  let url: URL;
  try { url = new URL(env.KSTAFF_BASE_URL ?? ''); } catch { throw badConfig(); }
  const unrelated = [env.STARMATE_MODEL_API_KEY, env.STARMATE_PREVIOUS_MODEL_API_KEY, env.STARMATE_AUTH_TOKEN,
    env.STARFLOW_API_KEY, env.STARFLOW_API_KEY_ID, env.OPENAI_API_KEY];
  if (!token || !/^[\x21-\x7E]+$/.test(token) || unrelated.some(value => value?.trim() === token) ||
    url.protocol !== 'https:' || url.href !== url.origin + '/') throw badConfig();
  const limit = new MinuteLimit(40);
  const suspended = new Map<string, number>();
  async function request(key: string, path: string, payload?: object, guard?: () => void, attempt = 0): Promise<unknown> {
    guard?.();
    const now = Date.now();
    const remaining = (suspended.get(key) ?? 0) - now;
    if (remaining > 0) throw new RateLimited(Math.ceil(remaining / 1000));
    limit.take(key);
    let response: Response, result: { code: number; data?: unknown };
    try {
      response = await send(url.origin + '/api/open/v1/' + path, {
        method: payload ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: { Authorization: 'Bearer ' + token, ...(payload && { 'Content-Type': 'application/json' }) },
        body: payload ? JSON.stringify(payload) : undefined,
      });
      result = response.ok ? z.object({ code: z.number(), data: z.unknown().optional() }).parse(await response.json()) : { code: response.status };
    } catch { throw unavailable(); }
    if (result.code === 429) {
      const until = (Math.floor(Date.now() / 60000) + 1) * 60000;
      suspended.set(key, until);
      throw new RateLimited(Math.ceil((until - Date.now()) / 1000));
    }
    if (result.code === 401 || result.code === 403)
      throw new RdError(ErrorCodes.forbidden, '请核对 KStaff 上报凭证及工号授权。');
    if (result.code === 400) throw new RdError(ErrorCodes.validation, 'KStaff 拒绝了报文，请核对工号、周期和指标映射。');
    // Retrying a POST could overwrite a report whose response was lost.
    if (result.code === 500 && !payload && attempt < 2) {
      await delay(3000);
      return request(key, path, undefined, guard, attempt + 1);
    }
    if (result.code !== 200) throw unavailable();
    return result.data;
  }
  return {
    origin: url.origin,
    async upload(input: KstaffUpload) {
      const { kind, ...body } = KstaffUpload.parse(input);
      const parsed = queued.safeParse(await request(body.employee_code, 'upload/' + kind, body));
      if (!parsed.success || (parsed.data.employee_code && parsed.data.employee_code !== body.employee_code)) throw unavailable();
      return parsed.data.record_id;
    },
    async receipt(code: string, id: string, guard?: () => void) {
      const parsed = receipt.safeParse(await request(code, 'data/receipt/' + recordId.parse(id), undefined, guard));
      if (!parsed.success || (parsed.data.record_id && parsed.data.record_id !== id) ||
        (parsed.data.employee_code && parsed.data.employee_code !== code)) throw unavailable();
      return parsed.data.status;
    },
    // This endpoint covers the entire token scope. Only expose it to deployment operators.
    missing(startDate: string, endDate: string) {
      if (!KstaffDay.safeParse(startDate).success || !KstaffDay.safeParse(endDate).success || endDate < startDate)
        throw new RdError(ErrorCodes.validation, '请按 YYYY-MM-DD 提供起止日期。');
      return request('operator', 'data/upload-status?' + new URLSearchParams({ startDate, endDate }));
    },
  };
}

export function kstaffFromEnv(env: NodeJS.ProcessEnv) {
  if (!env.STARMATE_KSTAFF_BINDINGS) return undefined;
  let bindings;
  try { bindings = KstaffBindings.parse(JSON.parse(env.STARMATE_KSTAFF_BINDINGS)); }
  catch { throw new Error('KStaff 绑定配置无效，请核对员工、项目、工号、上岗日期和三个不同的指标 ID'); }
  return { bindings, client: kstaffClient(env), wait: () => wait(2000) };
}
export type KstaffOptions = NonNullable<ReturnType<typeof kstaffFromEnv>>;
