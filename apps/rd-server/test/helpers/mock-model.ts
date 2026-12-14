import { createServer, type Server } from 'node:http';

/**
 * Local, loopback-only OpenAI-compatible SSE model used by synthetic DSH tests.
 * It never contacts a real model provider: every response is a scripted frame list.
 */
export interface ModelBody {
  model?: string;
  messages: Array<{
    role: string;
    content?: unknown;
    tool_call_id?: string;
    tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
  }>;
  tools?: Array<{ function?: { name?: string } }>;
}

export interface MockModelRequest {
  authorization?: string;
  body: ModelBody;
}

export interface MockModelHandle {
  /** `http://127.0.0.1:<port>/v1`, matching a DSH OpenAI-compatible base URL. */
  baseUrl: string;
  seen: MockModelRequest[];
  /** Raw SSE payloads sent back, in order, for credential-leak assertions. */
  responses: string[];
  close(): Promise<void>;
}

export interface MockModelOptions {
  /** SSE frames for a normal request. `null`/`undefined` leaves the request open (stopped runtime). */
  frames: (body: ModelBody) => unknown[] | null | undefined;
  /** HTTP status to fail with instead of streaming (e.g. 401). */
  reject?: (body: ModelBody) => number | undefined;
  /** Response body for a rejected request; defaults to `{}`. */
  rejectBody?: (body: ModelBody) => string | undefined;
  onRequest?: (request: MockModelRequest) => void;
}

export async function startMockModel(options: MockModelOptions): Promise<MockModelHandle> {
  const seen: MockModelRequest[] = [];
  const responses: string[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString()) as ModelBody;
      const request: MockModelRequest = { authorization: req.headers.authorization, body };
      seen.push(request);
      options.onRequest?.(request);
      const failure = options.reject?.(body);
      if (failure !== undefined) {
        res.writeHead(failure, { 'content-type': 'application/json' });
        res.end(options.rejectBody?.(body) ?? '{}');
        return;
      }
      const frames = options.frames(body);
      if (frames == null) return;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const chunk of frames) {
        const payload = `data: ${JSON.stringify(chunk)}\n\n`;
        responses.push(payload);
        res.write(payload);
      }
      responses.push('data: [DONE]\n\n');
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('mock model 没有端口');
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    seen,
    responses,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

export function sseToolCall(name: string, args: unknown, id: string): unknown[] {
  return [{ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name: name === 'skill' ? name : `mcp__starmate__${name}`, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] }];
}

export function sseText(text = 'done'): unknown[] {
  return [{ choices: [{ delta: { content: text }, finish_reason: 'stop' }] }];
}

/** The last platform node prompt ({@code L4 CURRENT TASK INPUT}) sent in this request. */
export function lastPromptIndex(body: ModelBody): number {
  return body.messages.findLastIndex((message) => message.role === 'user' &&
    JSON.stringify(message.content).includes('L4 CURRENT TASK INPUT'));
}

export function promptText(body: ModelBody): string {
  const message = body.messages[lastPromptIndex(body)];
  return typeof message?.content === 'string' ? message.content : JSON.stringify(message?.content ?? '');
}

export interface ObservedCall {
  id?: string;
  name: string;
  args: Record<string, unknown>;
  /** Raw tool result text, present when the runtime already returned it in a later request. */
  result?: string;
}

/** Tool calls issued since the last platform node prompt, with best-effort results. */
export function callsSincePrompt(body: ModelBody): ObservedCall[] {
  const start = lastPromptIndex(body);
  const results = new Map<string, string>();
  for (const message of body.messages.slice(start + 1)) {
    if (message.role === 'tool' && message.tool_call_id) {
      results.set(message.tool_call_id, typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? ''));
    }
  }
  const calls: ObservedCall[] = [];
  for (const message of body.messages.slice(start + 1)) {
    for (const call of message.tool_calls ?? []) {
      if (!call.id) continue;
      let args: Record<string, unknown>;
      try { args = JSON.parse(call.function?.arguments ?? '{}') as Record<string, unknown>; } catch { args = {}; }
      calls.push({ id: call.id, name: (call.function?.name ?? '').replace('mcp__starmate__', ''), args, ...(results.has(call.id) ? { result: results.get(call.id)! } : {}) });
    }
  }
  return calls;
}

/** Every tool call in the whole conversation, with any results present in the same request. */
export function conversationCalls(body: ModelBody): ObservedCall[] {
  const results = new Map<string, string>();
  for (const message of body.messages) {
    if (message.role === 'tool' && message.tool_call_id) {
      results.set(message.tool_call_id, typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? ''));
    }
  }
  const calls: ObservedCall[] = [];
  for (const message of body.messages) {
    for (const call of message.tool_calls ?? []) {
      if (!call.id) continue;
      let args: Record<string, unknown>;
      try { args = JSON.parse(call.function?.arguments ?? '{}') as Record<string, unknown>; } catch { args = {}; }
      calls.push({ id: call.id, name: (call.function?.name ?? '').replace('mcp__starmate__', ''), args, ...(results.has(call.id) ? { result: results.get(call.id)! } : {}) });
    }
  }
  return calls;
}

export function toolNamesSincePrompt(body: ModelBody): string[] {
  return callsSincePrompt(body).map((call) => call.name);
}

/** Deterministic, conversation-unique tool call id for scripted responses. */
export function nextCallId(body: ModelBody, tag: string): string {
  const count = body.messages.reduce((total, message) => total + (message.tool_calls?.length ?? 0), 0);
  return `${tag}-${count}`;
}
