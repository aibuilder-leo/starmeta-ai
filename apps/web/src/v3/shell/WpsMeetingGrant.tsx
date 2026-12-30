import { useEffect, useRef, useState } from 'react';
import { rd, withRequestKey } from '../http';
import { wpsMeetingResult } from '../meetings';
import { MeetingListQuery, WpsMeetingCopy, WpsMeetingEntry, WpsMeetingConfirmation, WpsMeetingGrantResult, WpsMeetingImport, WpsMeetingGrant, WpsMeetingGrantInfo } from '@starmeta-ai/contracts/rd/browser';
import { rdFetch } from '../../rd-transport';
import type { Project } from '../types';
import { meetingLink } from './route';

// WPS text receipts end with a link. On the web, keep the warning and link to this project's own note.
function SavedMeeting({ message, projectId }: { message: string; projectId: string }) {
  const link = /\nhttps?:\/\/[^\s#]+(#\/v3\/meetings\/\S+\?shell=3&noteId=([a-f0-9-]+))$/iu.exec(message);
  const noteId = link?.[2];
  if (!link || !noteId || !MeetingListQuery.safeParse({ projectId, noteId }).success ||
      link[1] !== meetingLink(projectId, noteId)) return <p role="status">{message}</p>;
  return <p role="status">{message.slice(0, link.index)} <a href={meetingLink(projectId, noteId)}>查看纪要</a></p>;
}

function useMeetingImport(projectId: string) {
  const current = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    const request = new AbortController();
    current.current = request;
    return () => request.abort();
  }, [projectId]);
  return (form: WpsMeetingImport | WpsMeetingConfirmation) => {
    const path = '/api/wps/meeting-import', signal = current.current?.signal;
    return withRequestKey(path, 'POST', form, async idempotencyKey => {
      const first = await rd(path, { method: 'POST', body: form, respondAsync: true, idempotencyKey, signal });
      return WpsMeetingGrantResult.parse(await wpsMeetingResult(first, form.projectId, signal));
    });
  };
}

function HostImport({ projectId, onSaved }: { projectId: string; onSaved: (message: string) => void }) {
  const importMeeting = useMeetingImport(projectId);
  const [confirmation, setConfirmation] = useState('');
  const [file, setFile] = useState<File>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const valid = WpsMeetingImport.shape.confirmation.safeParse(confirmation).success;
  async function submit() {
    if (!file || !valid || busy) return;
    setBusy(true);
    setError('');
    try {
      const copy = WpsMeetingCopy.parse(JSON.parse(await file.text()));
      const form = WpsMeetingImport.parse({ ...copy, projectId, confirmation });
      const result = await importMeeting(form);
      if (result.saved) onSaved(result.message);
      else setError(result.message);
    } catch (e) {
      setError(e instanceof SyntaxError || (e instanceof Error && e.name === 'ZodError')
        ? '请使用包含 meetingId 和 text 的 JSON 转写文件，正文最多 32000 字。' : '未能导入，请核对本人账号、确认码和纪要列表后重试。');
    } finally { setBusy(false); }
  }
  return <details className="host-import">
    <summary>无法打开 WPS 授权页？导入本人导出的转写</summary>
    <p>选择本场的 JSON 文件，包含会议编号 meetingId 和转写正文 text。确认后交给模型整理，仅你可见。请勿上传登录凭证。</p>
    <label>本人转写文件<input type="file" accept=".json,application/json" disabled={busy} onChange={e => {
      const chosen = e.target.files?.[0];
      const tooLarge = chosen && chosen.size > 192 * 1024;
      setError(tooLarge ? '文件过大，请确认正文在 32000 字以内。' : '');
      setFile(tooLarge ? undefined : chosen);
    }}/></label>
    <div className="acts">
      <label className="minutes-title">WPS 私信确认码<input type="text" autoComplete="off" maxLength={8} spellCheck={false}
        disabled={busy} value={confirmation} onChange={e => setConfirmation(e.target.value.trim().toUpperCase())}/></label>
      <button className="btn ink" type="button" disabled={busy || !valid || !file} onClick={() => void submit()}>
        {busy ? '正在整理…' : '确认导入并整理'}</button>
    </div>
    {error && <p role="alert">{error}</p>}
  </details>;
}

function PersonalConfirmation({projectId,onSaved}:{projectId:string;onSaved:(message: string)=>void}){
  const [code,setCode]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const importMeeting = useMeetingImport(projectId);
  const form=WpsMeetingConfirmation.safeParse({projectId,confirmation:code}).data;
  async function submit(){
    if(!form||busy)return;
    setBusy(true);setError('');
    try{
      const result=await importMeeting(form);
      if(result.saved)onSaved(result.message);
      else setError(result.message);
    }catch{setError('请核对账号和确认码后重试。');}
    finally{setBusy(false);}
  }
  return <>
    <p>用已连接的本人 WPS 账号读取本场转写，交给模型整理为个人纪要。</p>
    <div className="acts">
      <label>本场确认码<input type="text" autoComplete="off" maxLength={8} disabled={busy}
        value={code} onChange={e=>setCode(e.target.value.trim().toUpperCase())}/></label>
      <button className="btn ink" type="button" disabled={busy||!form} onClick={()=>void submit()}>
        {busy?'正在整理…':'确认读取并整理'}</button>
    </div>
    {error&&<p role="alert">{error}</p>}
  </>;
}

export function WpsMeetingEntryCard({ projectId, onSaved }: { projectId: string; onSaved: () => void }) {
  const [saved, setSaved] = useState('');
  const [href, setHref] = useState<string>();
  const [personal,setPersonal]=useState<boolean|'import_only'>(false);
  const [open,setOpen]=useState(location.hash.endsWith('?shell=3&confirm=1'));
  const target=new URL(location.href);
  target.search='';
  target.hash=meetingLink(projectId)+'?shell=3&confirm=1';
  useEffect(() => {
    const request = new AbortController();
    void rdFetch('/api/wps/meeting-entry?' + new URLSearchParams({ projectId }), {
      signal: request.signal, mode: 'same-origin', redirect: 'error', cache: 'no-store',
    }).then(async response => {
      if (!response.ok) return;
      const { launch,personal } = WpsMeetingEntry.parse(await response.json());
      if(personal&&!request.signal.aborted){setPersonal(personal);return;}
      if (!launch || request.signal.aborted) return;
      const destination = new URL(new URL(launch).searchParams.get('url')!);
      if (destination.hash === meetingLink(projectId) + '?shell=3') setHref(launch);
    }).catch(() => { /* Project notes remain usable when the WPS entry is unavailable. */ });
    return () => request.abort();
  }, [projectId]);
  if (saved) return <SavedMeeting message={saved} projectId={projectId} />;
  const done = (message: string) => { setSaved(message); onSaved(); };
  if(personal){
    return <section className="card blue wps-grant" aria-label="WPS 会议确认">
      {personal===true&&<a className="btn ink" href={target.href} onClick={()=>setOpen(true)}>确认本场 WPS 会议</a>}
      {personal===true&&open&&<PersonalConfirmation projectId={projectId} onSaved={done}/>}
      <HostImport projectId={projectId} onSaved={done}/>
    </section>;
  }
  if (!href) return null;
  return <section className="card blue wps-grant" aria-label="WPS 会议确认">
    <details><summary>其他方式 · 单场授权或文件导入</summary>
    <p>请用主持人账号登录电脑端 WPS 协作。打开后，在本项目的会议纪要页输入 WPS 私信中的 8 位确认码，选择转写来源并授权整理。</p>
    <div className="acts"><a className="btn ink" href={href} rel="noreferrer">在 WPS 中确认本场会议</a></div>
    <HostImport projectId={projectId} onSaved={done} />
  </details></section>;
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
    const timeout = setTimeout(() => request.abort(), 600_000);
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
      <p>请先告知参会人。确认后，SkyCoder 将读取这场会议的转写，原文与纪要仅你本人可见，保存在「{project.name}」的个人纪要中。</p>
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
    {result && (result.saved ? <SavedMeeting message={result.message} projectId={projectId} /> :
      <p role="alert">{result.message}</p>)}
  </section>;
}
