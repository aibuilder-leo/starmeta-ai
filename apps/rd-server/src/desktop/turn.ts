import { randomBytes } from 'node:crypto';
import type { DesktopProof } from '@starmeta-ai/contracts/rd';
import type { DshModelConfig } from '../dsh-coding';
import { authorized, body, json, openRuntimeListener } from '../runtime-http';
import { desktopFetch } from './model';
import { digest, requireDesktop } from './recipes';

// One disposable credential per clean Studio window. Never pass the provider
// credential into a client under test or persist request/response bodies.
export async function openTurn(config: DshModelConfig, signal: AbortSignal) {
  const token = randomBytes(24).toString('hex');
  const marker = 'SKY' + randomBytes(7).toString('hex').toUpperCase();
  const prompt = '仅把以下两段英文和数字按顺序拼成一行，原样回复，不要空格、标点、代码框或解释，不调用工具。第一段 '
    + marker.slice(0, 9) + ' 第二段 ' + marker.slice(9);
  let armed = false, titled = false;
  let receipt: Omit<NonNullable<DesktopProof['turn']>, 'session'> | undefined;
  let error = '模型没有收到本轮窗口请求';
  const relay = await openRuntimeListener(undefined, async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions' || !authorized(req.headers.authorization, token))
        return json(res, 403, {});
      const data = await body(req) as { model?: string; messages?: Array<{ role?: string }>; stream?: boolean; max_tokens?: number };
      // DSH can race two streaming requests containing the same user text.
      // The session-title request has its own allowance, never a turn receipt.
      if (!data.stream || data.model !== config.model || !Array.isArray(data.messages)
          || !data.messages.some(m => m?.role === 'user' && JSON.stringify(m).includes(prompt))) return json(res, 403, {});
      const title = data.messages.length === 2
        && JSON.stringify(data.messages[0]).includes('Create a concise title');
      if (title) {
        if (titled) return json(res, 403, {});
        titled = true;
      } else {
        if (!armed || data.messages.length <= 2) return json(res, 403, {});
        armed = false;
        error = '模型请求失败，请核对授权和用量';
      }
      const payload = JSON.stringify({ ...data, model: config.model, max_tokens: title ? 64 : 1024 });
      const response = await desktopFetch(config.baseUrl + '/chat/completions', {
        method: 'POST', body: payload, redirect: 'error', signal,
        headers: { 'content-type': 'application/json', ...(config.apiKey ? { authorization: 'Bearer ' + config.apiKey } : {}) },
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        if (!title) error = '模型服务返回 HTTP ' + response.status;
        return json(res, 502, {});
      }
      const type = response.headers.get('content-type') ?? '';
      res.writeHead(200, { 'content-type': type });
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.byteLength;
        if (bytes > 2 * 1024 * 1024) throw new Error();
        chunks.push(Buffer.from(chunk));
        res.write(chunk);
      }
      if (title) { res.end(); return; }
      const raw = Buffer.concat(chunks).toString('utf8');
      const events = type.includes('text/event-stream')
        ? raw.split(/\r?\n/).filter(line => line.startsWith('data:') && line.slice(5).trim().startsWith('{')).map(line => JSON.parse(line.slice(5)))
        : [JSON.parse(raw)];
      const answer = events.map(e => e.choices?.[0]?.delta?.content ?? e.choices?.[0]?.message?.content ?? '').join('').trim();
      const id = events.find(e => e.id)?.id ?? response.headers.get('x-request-id');
      const model = events.find(e => e.model)?.model;
      error = '模型回执、请求标记或回复不符';
      if (model === config.model && typeof id === 'string' && /^[\w./:-]{1,150}$/.test(id) && answer === marker) {
        receipt = { marker, model, requestId: id, request: digest(payload), reply: digest(answer) };
      }
      res.end();
    } catch {
      if (!res.headersSent) json(res, 502, {});
      else res.destroy();
    }
  });
  return {
    env: { OPENAI_BASE_URL: 'http://127.0.0.1:' + relay.port + '/v1', AGENTKIT_MODEL_API_KEY: token,
      MODEL_PROVIDER: 'ksyun', OPENAI_MODEL_NAME: config.model },
    prompt, marker, arm() { armed = true; },
    result(session: string) {
      requireDesktop(receipt && session, error);
      return { ...receipt, session: digest(session) };
    },
    error: () => error,
    close: relay.close,
  };
}
