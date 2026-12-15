import { useEffect, useRef, useState } from 'react';
import type { DeliveryView } from '../types';
import { deliveryStatus, versionFacts } from './evidence';
import './version-comparison.css';

type Props = {
  versions: DeliveryView[];
  selected: number | undefined;
  close: (version?: number) => void;
};

export function VersionComparison({ versions, selected, close }: Props) {
  // Keep the pair stable when polling discovers a new delivery.
  const [from, setFrom] = useState(() => versions.find(d => d.version === selected && d !== versions.at(-1))?.version ?? versions[0]!.version);
  const [to, setTo] = useState(() => versions.at(-1)!.version);
  const older = versions.find(d => d.version === from);
  const newer = versions.find(d => d.version === to);
  const pane = useRef<HTMLElement>(null);
  useEffect(() => {
    const panel = pane.current;
    if (!panel) return;
    panel.focus({ preventScroll:true });
    const region = panel.closest('main');
    if (region && panel.getBoundingClientRect().top < region.getBoundingClientRect().top) panel.scrollIntoView({ block:'start' });
  }, []);
  const options = (items: DeliveryView[]) => items.map(d =>
    <option key={d.version} value={d.version}>第 {d.version} 版</option>);

  return <section aria-label="版本对照" className="version-comparison" tabIndex={-1} ref={pane}>
    <header>
      <h2>版本对照</h2>
      <button type="button" className="brief-text" onClick={() => close()}>返回单版</button>
    </header>
    {!older || !newer ? <p role="status">版本记录已更新，请返回单版重新选择。</p> : <>
      <div className="compare-pair">
        <select aria-label="较早版本" value={from} onChange={e => setFrom(Number(e.target.value))}>
          {options(versions.filter(d => d.version < to))}
        </select>
        <svg aria-hidden="true" viewBox="0 0 38 16" width="38" height="16">
          <path d="M2 8h33m-6-6 6 6-6 6" stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round"/>
        </svg>
        <select aria-label="较新版本" value={to} onChange={e => setTo(Number(e.target.value))}>
          {options(versions.filter(d => d.version > from))}
        </select>
      </div>
      <p className="compare-caption" role="status"><ComparisonCaption older={older} newer={newer}/></p>
      <div className="compare-snapshot">
        {[older, newer].map(entry => {
          const facts = versionFacts(entry);
          return <div key={entry.version}>
            <b>第 {entry.version} 版 · {deliveryStatus(entry.status)}</b>
            <span>{facts.mismatch ? '证据不一致' : facts.tests.text}</span>
          </div>;
        })}
      </div>
      <div className="compare-sheets">
        <Revision key={from} entry={older} open={close}/>
        <Revision key={to} entry={newer} open={close}/>
      </div>
    </>}
  </section>;
}

function ComparisonCaption({ older, newer }: { older: DeliveryView; newer: DeliveryView }) {
  const a = versionFacts(older), b = versionFacts(newer);
  const sameBase = older.baseSha && older.baseSha === newer.baseSha;
  if (!sameBase) return <>两版基线不同或缺失，改动量按各自基线统计</>;
  if (!a.mismatch && !b.mismatch && a.commit && a.commit === b.commit)
    return <strong>两版指向同一提交，代码未变。请核对两次审阅意见。</strong>;
  return <>两版均相对基线 <code>{older.baseSha.slice(0, 8)}</code> 统计改动</>;
}

function ReviewNote({ entry }: { entry: DeliveryView }) {
  const [expanded, setExpanded] = useState(false);
  const note = entry.reworkComment?.trim();
  if (!note) return <span className="compare-quiet">{entry.status === 'accepted' ? '本版已通过验收。'
    : entry.status === 'rejected' ? '未附退回意见。' : '暂无审阅意见。'}</span>;
  const text = Array.from(note);
  return <div className="compare-note">
    {text.length <= 130 || expanded ? note : text.slice(0, 130).join('') + '…'}
    {text.length > 130 && <button type="button" className="brief-text" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>{expanded ? '收起' : '阅读完整意见'}</button>}
  </div>;
}

function Revision({ entry, open }: { entry: DeliveryView; open: Props['close'] }) {
  const facts = versionFacts(entry);
  const changes = !facts.mismatch && facts.changes?.totals;
  const review = !facts.mismatch && facts.review;
  return <article aria-label={'第 ' + entry.version + ' 版'}>
    <header>
      <h3>第 {entry.version} 版</h3>
      <span className="compare-decision" data-state={entry.status}>{deliveryStatus(entry.status)}</span>
      {!facts.mismatch && facts.commit && <code title={facts.commit}>{facts.commit.slice(0, 8)}</code>}
    </header>
    <div className="compare-outcome">
      <span>验证记录</span>
      {facts.mismatch ? <strong className="brief-danger">证据与本版不一致</strong> : <>
        <strong>{facts.tests.text}</strong>
        {entry.evidence?.passed === false && <span className="brief-danger">本版未通过整体验证</span>}
        {!!facts.checks && <div className="compare-checks">
          <span>{facts.verified} / {facts.checks} 项条件通过</span>
          {facts.manual > 0 && <span>{entry.manualConfirmation ? facts.manual+' 项已人工核对' : facts.manual+' 项需人工核对'}</span>}
          {facts.checks > facts.manual + facts.verified && <span>{facts.checks - facts.manual - facts.verified} 项未通过</span>}
        </div>}
      </>}
    </div>
    <div className="compare-review">
      <h4>{entry.status === 'rejected' ? '退回意见' : '审阅记录'}</h4>
      <ReviewNote entry={entry}/>
      {review && <div className="compare-cross"><b>{review.reviewerName} · 交叉检查</b>{review.summary}</div>}
    </div>
    <div className="compare-files">
      <h4>文件改动</h4>
      {changes && facts.changes ? <>
        <span>{changes.files} 个文件</span>
        <code className="compare-added">+{changes.additions}</code>
        <code className="compare-removed">−{changes.deletions}</code>
        {changes.binaryFiles > 0 && <span>含 {changes.binaryFiles} 个二进制文件</span>}
        {facts.changes.files.slice(0, 3).map(file => <code className="compare-file" key={file.path}>{file.path}</code>)}
        {facts.changes.filesTruncated && <span className="compare-quiet">文件清单已截断</span>}
        {facts.changes.files.length > 3 && <span className="compare-quiet">其余文件请查看单版记录</span>}
      </> : <span className="compare-quiet">没有可核对的文件记录</span>}
    </div>
    <footer>
      <button type="button" className="brief-text" onClick={() => open(entry.version)}>
        查看第 {entry.version} 版 <span aria-hidden="true">↗</span>
      </button>
    </footer>
  </article>;
}
