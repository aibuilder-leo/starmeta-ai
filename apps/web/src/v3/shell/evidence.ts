import { MeetingListQuery, testCaseCounts } from '@starmeta-ai/contracts/rd/browser';
import type { V3Session, DeliveryView } from '../types';
import { meetingLink } from './route';

type Check = NonNullable<NonNullable<V3Session['evidence']>['tests']>[number];

/** The task owns the project scope. Never turn an external provider's sourceUri into a meeting link. */
export function meetingEvidence(view: V3Session) {
  const projectId = view.task.projectId;
  if (!projectId) return [];
  return (view.session.knowledge?.meetings?.hits ?? []).flatMap(hit => {
    if (hit.knowledgeBaseId !== 'project-meetings' || !hit.documentId ||
      !MeetingListQuery.safeParse({ projectId, noteId: hit.documentId }).success) return [];
    return [{ id: hit.documentId + '/' + hit.chunkId, href: meetingLink(projectId, hit.documentId),
      title: hit.locator ? hit.title + ' · ' + hit.locator : hit.title, text: hit.text }];
  });
}

// Do not include logs, diffs, private links or memory bodies in the summary.
export function excerpt(value: string, limit = 52) {
  const text = Array.from(value.replace(/(?:https?:\/\/|www\.)[^\s]+/giu, '〔链接〕').replace(/\s+/gu,' ').trim());
  return text.length > limit ? text.slice(0,limit).join('') + '…' : text.join('');
}

/** The command exit code alone does not establish how many assertions passed. */
export function testSummary(tests: Check[] = []) {
  if (!tests.length) return { ok: false, text: '暂无测试记录' };
  if (tests.some(t => t.simulated)) {
    const text = tests.every(t => t.simulated) ? '模拟测试，未实际执行' : '含模拟结果，请逐条核对';
    return { ok: false, text, label:'模拟测试' };
  }
  const ok = tests.every(t => t.status === 'pass' && t.exitCode === 0 && !t.failed && !t.unknown && !t.notRun);
  let cases = 0, commands = 0;
  for (const test of tests) {
    const counts = testCaseCounts(test);
    if (ok) {
      if (counts) cases += counts.passed;
      else commands++;
    } else if (counts?.failed) cases += counts.failed;
    else if (test.status === 'fail' || (test.exitCode != null && test.exitCode !== 0)) commands++;
  }
  const outcome = ok ? '通过' : '失败';
  const text = [cases && cases + ' 项测试' + outcome, commands && commands + ' 条命令' + outcome].filter(Boolean).join(' · ');
  return { ok, text: text || '测试结果未确认', total: ok ? cases || commands : undefined, label: cases ? '测试通过' : '命令通过' };
}

export function deliveryLabel(v: Pick<V3Session,'task'|'mr'|'plan'>) {
  if (v.mr) return v.mr.simulated ? '模拟 PR' : 'PR';
  if (v.task.workKind === 'review' || v.task.workKind === 'analysis') return '报告';
  return v.plan?.delivery === 'diff' ? '补丁' : '交付';
}

/** During rework the service keeps previous results visible for the version history. */
export function versionOf(v:V3Session) {
  return v.deliveries.find(d=>d.version===v.task.deliveryVersion);
}
export function proofOf(v: {
  task: Pick<V3Session['task'],'deliveryVersion'>;
  deliveries: Pick<V3Session['deliveries'][number],'version'|'evidence'>[];
  evidence: V3Session['evidence'];
}) {
  const proof = v.deliveries.find(item=>item.version===v.task.deliveryVersion)?.evidence ?? v.evidence;
  if (!proof) return null;
  if (proof.deliveryVersion == null) return v.task.deliveryVersion > 1 ? null : proof;
  return proof.deliveryVersion === v.task.deliveryVersion ? proof : null;
}
export function reviewOf(delivery?: Pick<DeliveryView,'version'|'evidence'|'candidateReview'>) {
  const review = delivery?.candidateReview;
  const proof = delivery?.evidence;
  return review && proof?.passed && proof.id && proof.id === review.evidenceId && proof.commitSha === review.commitSha
    && proof.deliveryVersion === delivery?.version && review.deliveryVersion === delivery?.version ? review : undefined;
}
export function currentReport(v:V3Session) {
  return versionOf(v)?.report ?? (v.task.deliveryVersion===1 || proofOf(v) ? v.report : null);
}

// A report alone, a simulated review or an unversioned old event cannot establish publication.
export function reviewPublication(v: V3Session, version = v.task.deliveryVersion) {
  if (v.mr?.simulated) return;
  const report = version === v.task.deliveryVersion ? currentReport(v) : v.deliveries.find(d => d.version === version)?.report;
  if (!report || !('findings' in report) || !report.findings.length) return;
  return v.timeline.findLast(event => event.type === 'review.published' && event.deliveryVersion === version);
}

/** Preserve the original request below the summary, including the context added by task cards. */
export function replayTitle(task: Pick<V3Session['task'], 'title' | 'goal'>, stage?: string) {
  const first = task.goal?.trim().split(/\r?\n/u, 1)[0]?.trim() || task.title;
  const line = stage === 'build' ? first.replace(/^【按方案开发】\s*/u, '')
    : stage === 'design' ? first.replace(/^方案设计[：:]\s*/u, '') : first;
  if (line.length <= 68) return line || task.title;
  const sentence = line.split(/[。！？]/u, 1)[0]?.trim();
  return sentence && sentence.length <= 68 ? sentence : task.title;
}

/** A prior PR can stay on the work item while a new version is still being verified. */
export function currentRequest(mr: V3Session['mr'], proof: V3Session['evidence'] | undefined) {
  if (!mr || !proof?.passed || !proof.commitSha || mr.sha !== proof.commitSha) return null;
  return mr;
}

/** The server orders artifacts newest first. A retry can leave several records for one version. */
export function deliveryRecords(deliveries: DeliveryView[]) {
  const counts = new Map<number,number>();
  for (const d of deliveries) counts.set(d.version,(counts.get(d.version) ?? 0)+1);
  const remaining = new Map(counts);
  return deliveries.map(item=>{
    const position = remaining.get(item.version)!;
    remaining.set(item.version,position-1);
    const total = counts.get(item.version)!;
    const key = [item.version, item.kind, position, item.reportHash ?? item.commitSha, item.submittedAt].join('/');
    return {item, key, position, total, latest:position===total};
  });
}

export function latestDeliveries(deliveries: DeliveryView[]) {
  return deliveryRecords(deliveries).filter(row=>row.latest).map(row=>row.item);
}

/** A comparison belongs to two delivered revisions, never a work item in flight. */
export function deliveredVersions(deliveries: DeliveryView[]) {
  return latestDeliveries(deliveries).filter(d => d.kind === 'coding').sort((a,b) => a.version - b.version);
}

/** Older accepted deliveries have no row-level attestation. Never infer it from acceptance. */
export function manualStatus(delivery: DeliveryView | undefined, proof: V3Session['evidence'] | undefined, index?: number) {
  const record = delivery?.manualConfirmation;
  const rows = proof?.checks?.flatMap((c,i)=>c.result==='unverified'?[i]:[]) ?? [];
  if (record && record.evidenceId===proof?.id && rows.length && rows.length===record.checkIndexes.length &&
      rows.every((i,pos)=>record.checkIndexes[pos]===i) && (index===undefined || rows.includes(index))) return '已人工核对';
  return delivery?.status==='accepted' ? '未记录人工核对' : '需人工核对';
}

export function deliveryStatus(status: DeliveryView['status']) {
  return { submitted:'已提交', rejected:'已退回', accepted:'已通过', partial:'部分交付' }[status];
}

/** An older delivery must stand on its own. Do not borrow the current session's proof. */
export function versionFacts(d: DeliveryView) {
  const proof = d.evidence;
  const files = d.codingArtifacts;
  const commits = [d.commitSha, proof?.commitSha, files?.commitSha].filter(Boolean);
  const bases = [d.baseSha, proof?.baseSha, files?.baseSha].filter(Boolean);
  if ((proof && proof.deliveryVersion !== d.version) || new Set(commits).size > 1 || new Set(bases).size > 1)
    return { mismatch:true } as const;

  const verified = proof?.checks?.filter(row => row.result === 'pass').length ?? 0;
  const manual = proof?.checks?.filter(row => row.result === 'unverified').length ?? 0;
  return {
    mismatch:false, commit:commits[0], tests:testSummary(proof?.tests),
    checks:proof?.checks?.length ?? 0, verified, manual,
    review:reviewOf(d), changes:files?.status === 'available' ? files : undefined,
  } as const;
}

/** Only show a green result beside the patch it actually verified. */
export function deliveryProof(session: V3Session) {
  const proof = proofOf(session);
  const delivery = versionOf(session);
  if (proof?.baseSha && session.task.baseSha && proof.baseSha !== session.task.baseSha) return null;
  if (delivery && proof && versionFacts({ ...delivery, evidence: proof }).mismatch) return null;
  return proof;
}

export function unreadSummary(ids: string[]) {
  if (!ids.length) return '';
  const names = ids.flatMap(id => id === 'monitor' ? ['监控'] : id === 'log' ? ['日志'] : id === 'pipeline' ? ['流水线'] : []);
  const others = ids.length - names.length;
  if (others) names.push(others + ' 个系统');
  return '未读取' + names.join('、');
}

/** Show the open question before counts. Never carry feedback across delivery versions. */
export function deliveryFocus(v: V3Session) {
  const delivery = versionOf(v);
  const proof = deliveryProof(v);
  if (!delivery || !proof || delivery.status !== 'submitted' || delivery.report || proof.tests?.some(t => t.simulated)) return;
  const checks = proof.checks ?? [];
  const failed = checks.find(check => check.result === 'fail');
  if (failed) return '这项没通过：' + excerpt(failed.text, 100);
  if (!proof.passed) return '这版没通过验证，请先看验证记录。';
  const review = reviewOf(delivery);
  if (review?.needsAttention) return review.reviewerName + ' 提醒你核对：' + excerpt(review.summary, 100);
  const manual = checks.filter(check => check.result === 'unverified');
  if (!manual.length || manualStatus(delivery, proof) === '已人工核对') return;
  const label = manual.length === 1 ? '还需人工核对' : '还有 ' + manual.length + ' 项要人工核对，先看这一项';
  return label + '：' + excerpt(manual[0]!.text, 100);
}
