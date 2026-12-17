import type { ExplorationIdea, ExplorationReport } from '@starmeta-ai/contracts/rd/browser';

export const signalName = { competitor: '友商', research: '研究', market: '市场', project: '本项目' };
export const time = (iso: string) => new Date(iso).toLocaleString('zh-CN',{ month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit' });

export function experiment(idea: ExplorationIdea, report: ExplorationReport) {
  return [idea.title, '基线 ' + report.base, '建议先验证以下假设，再实施最小变更。', idea.problem, idea.recommendation,
    '待确认 · ' + idea.uncertainty, '验收标准 · ' + idea.measure,
    ...idea.proof.map(p => '核对 ' + p.path + ' 第 ' + p.line + ' 行'),
    ...idea.cases.map((test,i) => (i+1) + '. ' + test.input + ' → ' + test.expected)].join('\n\n');
}

export function downloadReport(report: ExplorationReport) {
  const rows = ['# 项目探索',report.goal,report.employee + ' · ' + report.createdAt + ' · ' + report.branch + ' · ' + report.base,
    report.summary,report.work,...report.ideas.flatMap(idea => [
      '## ' + idea.title,idea.impact,experiment(idea,report),
      ...idea.proof.map(p => '    ' + p.path + ':' + p.line + '  ' + p.text),
      '依据 · ' + [...idea.commits,...idea.signals].join(' · '),
      ...(idea.decision ? ['决定 · ' + idea.decision.choice + ' · ' + idea.decision.reason] : []),
    ]), '## 公开资料', ...report.signals.map(s => [s.id,s.title,s.url,s.fromSnapshot ? '资料快照' : '直接获取',s.fetchedAt,s.digest,s.relevance].join(' · ')),
    '## 反例复核',...(report.review ?? []).flatMap(v => [(v.keep ? '保留 · ' : '排除 · ') + v.title, v.reason,
      ...v.context.map(p => '    ' + p.path + ':' + p.line + '  ' + p.text)]),
    '## 核对过的文件',...report.inspected,'## 迭代记录',...report.history.map(h => h.sha + ' · ' + h.subject)];
  const link = document.createElement('a');
  const url = URL.createObjectURL(new Blob([rows.join('\n\n')],{type:'text/plain;charset=utf-8'}));
  link.href = url;
  link.download = 'exploration-' + report.base.slice(0,8) + '-' + report.id.slice(0,8) + '.txt';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url),1000);
}
