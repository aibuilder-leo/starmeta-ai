import { WpsMeetingGrant, WpsMeetingGrantResult, WpsWebLogin, WpsWebSession, WpsWebStart } from '@starmeta-ai/contracts/rd/browser';
import { wpsMeetingResult } from './v3/meetings';
import { enterpriseApi, rdFetch } from './rd-transport';

type Sdk = {
  ready(callback: () => void): void;
  requestAccess(options: {
    params: { app_id: string; scope_list: string[] };
    onSuccess(result: { code?: unknown }): void;
    onError(): void;
  }): void;
};

let loadedSdk: Sdk | undefined;

async function loadSdk(signal: AbortSignal) {
  if (loadedSdk) return loadedSdk;
  const script = document.createElement('script');
  script.src = 'https://qn.cache.wpscdn.cn/koa/sdk-demo/static/sdk/xz-sdk-v0.35.0.js';
  script.integrity = 'sha384-VQ6sf4tYvnz3NlQUJpgnCn6H8iLTxQggXH/yUf9xxt5TZgyamjhxpG+KkHmopk45';
  script.crossOrigin = 'anonymous';
  script.referrerPolicy = 'no-referrer';
  try {
    await new Promise<void>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(), { once: true });
      script.onload = () => resolve();
      script.onerror = () => reject();
      document.head.append(script);
    });
    signal.throwIfAborted();
    const sdk = (window as Window & { ksoxz_sdk?: Sdk }).ksoxz_sdk;
    if (!sdk) throw new Error();
    loadedSdk = sdk;
    return sdk;
  } finally {
    script.remove();
  }
}

// These calls establish the session. Using rdFetch here would first look up the old user.
async function post(action: 'start' | 'login', body: object, signal: AbortSignal) {
  const response = await fetch(enterpriseApi + '/api/auth/wps/' + action, {
    method: 'POST', mode: 'same-origin', credentials: 'same-origin', cache: 'no-store',
    redirect: 'error', referrerPolicy: 'strict-origin', signal,
    headers: { 'Content-Type': 'application/json', 'X-Starmate-Wps': '1' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error();
  return response.json();
}

async function requestCode(appId: string, scopes: string[], signal: AbortSignal) {
  signal.throwIfAborted();
  const sdk = await loadSdk(signal);
  await new Promise<void>((resolve, reject) => {
    signal.addEventListener('abort', () => reject(), { once: true });
    sdk.ready(resolve);
  });
  signal.throwIfAborted();
  const code = await new Promise<unknown>((resolve, reject) => {
    signal.addEventListener('abort', () => reject(), { once: true });
    sdk.requestAccess({
      params: { app_id: appId, scope_list: scopes },
      onSuccess: result => resolve(result?.code),
      onError: () => reject(),
    });
  });
  signal.throwIfAborted();
  return code;
}

export async function loginWithWps(signal: AbortSignal) {
  signal.throwIfAborted();
  const { appId, challenge } = WpsWebStart.parse(await post('start', {}, signal));
  const code = await requestCode(appId, ['kso.user_base.read'], signal);
  const body = WpsWebLogin.parse({ challenge, code });
  WpsWebSession.parse(await post('login', body, signal));
}

export async function grantWpsMeeting(appId: string, input: Omit<WpsMeetingGrant, 'code'>, signal: AbortSignal) {
  const scopes = input.kind === 'minutes'
    ? ['kso.meeting_minutes.read', 'kso.meeting_minutes_content.read']
    : ['kso.meeting_recording.read', 'kso.meeting_recording_content.read'];
  const code = await requestCode(appId, ['kso.user_base.read', ...scopes], signal);
  const body = WpsMeetingGrant.parse({ ...input, code });
  const response = await rdFetch('/api/wps/meeting-grant', {
    method: 'POST', mode: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'strict-origin', signal,
    headers: { 'Content-Type': 'application/json', Prefer: 'respond-async' }, body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error();
  return WpsMeetingGrantResult.parse(await wpsMeetingResult(await response.json(), input.projectId, signal));
}
