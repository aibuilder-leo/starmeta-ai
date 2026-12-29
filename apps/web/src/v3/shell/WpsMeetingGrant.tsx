import { useEffect, useRef, useState } from 'react';
import { WpsMeetingEntry, WpsMeetingGrant, WpsMeetingGrantInfo } from '@starmeta-ai/contracts/rd/browser';
import { rdFetch } from '../../rd-transport';
import type { Project } from '../types';
import { meetingLink } from './route';

export function WpsMeetingEntryCard({ projectId }: { projectId: string }) {
  const [href, setHref] = useState<string>();
  useEffect(() => {
    const request = new AbortController();
    void rdFetch('/api/wps/meeting-entry?' + new URLSearchParams({ projectId }), {
      signal: request.signal, mode: 'same-origin', redirect: 'error', cache: 'no-store',
    }).then(async response => {
      if (!response.ok) return;
      const { launch } = WpsMeetingEntry.parse(await response.json());
      if (!launch || request.signal.aborted) return;
      const destination = new URL(new URL(launch).searchParams.get('url')!);
      if (destination.hash === meetingLink(projectId) + '?shell=3') setHref(launch);
    }).catch(() => { /* Project notes remain usable when the WPS entry is unavailable. */ });
    return () => request.abort();
  }, [projectId]);
  if (!href) return null;
  return <section className="card blue wps-grant" aria-label="WPS 会议确认">
    <h2>待确认的 WPS 会议</h2>
    <p>请用主持人账号登录电脑端 WPS 协作。打开后，在本项目的会议纪要页输入 WPS 私信中的 8 位确认码，选择转写来源并授权整理。</p>
    <div className="acts"><a className="btn ink" href={href} rel="noreferrer">在 WPS 中确认本场会议</a></div>
  </section>;
}

export function WpsMeetingGrantCard({ project, onSaved }: { project: Project; onSaved: () => void }) {
  const [info, setInfo] = useState<ReturnType<typeof WpsMeetingGrantInfo.parse>>();
  const [confirmation, setConfirmation] = useState('');
  const [kind, setKind] = useState<WpsMeetingGrant['kind']>('minutes');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ saved: boolean; message: string }>();
  const inFlight = useRef<AbortController | undefined>(undefined);
  const projectId = project.id;
  useEffect(() => {
    const request = new AbortController();
    void rdFetch('/api/wps/meeting-grant?' + new URLSearchParams({ projectId }), {
      signal: request.signal, mode: 'same-origin', redirect: 'error', cache: 'no-store',
    }).then(async response => {
      if (!response.ok) return;
      const grant = WpsMeetingGrantInfo.parse(await response.json());
      if (!request.signal.aborted && grant.pending > 0) setInfo(grant);
    }).catch(() => { /* This optional action must not block the project notes. */ });
    return () => {
      request.abort();
      inFlight.current?.abort();
    };
  }, [projectId]);

  const valid = WpsMeetingGrant.shape.confirmation.safeParse(confirmation).success;
  async function submit() {
    if (!info || !valid || inFlight.current) return;
    const request = new AbortController();
    inFlight.current = request;
    setBusy(true);
    setResult(undefined);
    const timeout = setTimeout(() => request.abort(), 180_000);
    try {
      const { grantWpsMeeting } = await import('../../wps-login');
      const outcome = await grantWpsMeeting(info.appId, { projectId, confirmation, kind }, request.signal);
      if (request.signal.aborted) return;
      setResult(outcome);
      if (outcome.saved) {
        setConfirmation('');
        setInfo(info.pending > 1 ? { ...info, pending: info.pending - 1 } : undefined);
        onSaved();
      }
    } catch {
      setResult({ saved: false, message: '未能完成授权或整理，请检查项目纪要列表。如果还未生成，请用原确认码重试。' });
    } finally {
      clearTimeout(timeout);
      inFlight.current = undefined;
      setBusy(false);
    }
  }

  if (!info && !result) return null;
  return <section className="card blue wps-grant" aria-label="WPS 会议授权">
    {info && <>
      <h2>待确认的 WPS 会议 <span className="chip">{info.pending} 场</span></h2>
      <p>请先告知参会人。确认后，SkyCoder 将读取这场会议的转写，原文与纪要对「{project.name}」项目全员可见。私信注明收录时，整理结果会用于项目知识库。</p>
      <p>SkyCoder 仅在本次整理时使用你的 WPS 授权，不保存个人令牌。</p>
      <div className="acts" role="radiogroup" aria-label="转写来源">
        <label><input type="radio" name="wps-source" checked={kind === 'minutes'} disabled={busy}
          onChange={() => setKind('minutes')} />普通纪要</label>
        <label><input type="radio" name="wps-source" checked={kind === 'recordings'} disabled={busy}
          onChange={() => setKind('recordings')} />云录制</label>
      </div>
      <div className="acts">
        <label className="minutes-title">WPS 私信确认码<input type="text" maxLength={8} autoComplete="off" spellCheck={false}
          placeholder="8 位确认码" disabled={busy} value={confirmation}
          onChange={event => setConfirmation(event.target.value.trim().toUpperCase())} /></label>
        <button className="btn ink" type="button" disabled={busy || !valid} onClick={() => void submit()}>
          {busy ? '正在授权并整理…' : '确认并授权整理'}
        </button>
      </div>
    </>}
    {result && <p role={result.saved ? 'status' : 'alert'}>{result.message}</p>}
  </section>;
}
