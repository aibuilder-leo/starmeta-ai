import { useEffect, useState } from 'react';
import { type PersonalLimits, ONBOARDING_SKILLS } from '@starmeta-ai/contracts/rd/browser';
import { post } from '../http';
import { api } from '../api';
import { readyForProject } from '../employee/assignments';
import type { Project, V3Employee } from '../types';

/**
 * 新建员工向导（T6）：三步与演示稿一致（选岗位 / 基本信息 / 工作方式）。
 * 创建沿用现有新建员工接口；开启试用时，在负责的真实项目上派一个只读分析任务做上岗体检（决定 E3）。
 */
type Card = { id: string; name: string; desc: string; templateId: string | null; caps: string[]; pending?: string };
const CARDS: Card[] = [
  { id: 'architect', name: '架构师', desc: '方案设计、技术选型、评审设计', templateId: 'architect', caps: ['方案设计', '评审'] },
  { id: 'fullstack', name: '全栈研发', desc: '写代码、提 PR、问题分析', templateId: 'fullstack-engineer', caps: ['写代码并提 PR', '评审', '问题分析'] },
  { id: 'backend', name: '后端研发', desc: '接口、数据与服务端开发', templateId: 'backend-engineer', caps: ['写代码并提 PR', '问题分析'] },
  { id: 'reviewer', name: '评审员', desc: '只读评审 PR、交叉检查', templateId: 'review-engineer', caps: ['评审'] },
  { id: 'tester', name: '测试工程师', desc: '补测试、回归、测试报告', templateId: 'test-engineer', caps: ['写测试'] },
  { id: 'scientist', name: '首席科学家', desc: '实时信息收集与调研', templateId: 'chief-scientist', caps: ['受控调研'] },
  { id: 'advisor', name: '顾问', desc: '方案比较与决策建议', templateId: 'advisor', caps: ['受控调研'] },
];
const DEFAULT_NAMES: Record<string, string> = { architect: '小构', fullstack: '小全', backend: '小后', reviewer: '小审', tester: '小测', scientist: '小研', advisor: '小顾' };
const CAPS = ['写代码并提 PR', '评审', '问题分析', '方案设计', '写测试', '非生产发布'];
/** 能力上限由选中的岗位修订决定。 */
const SKILL_OF: Record<string, 'code' | 'review' | 'observe' | 'release' | 'research' | null> = {
  '写代码并提 PR': 'code', 评审: 'review', 问题分析: 'observe', 非生产发布: 'release', 方案设计: 'observe', 写测试: 'code', 受控调研: 'research',
};
export function Wizard({ projects, initialProjectId, onClose, onCreated }: {
  projects: Project[]; initialProjectId?: string | undefined; onClose: () => void; onCreated: (employee: V3Employee) => void;
}) {
  const [step, setStep] = useState(0);
  const [limits, setLimits] = useState<PersonalLimits>();
  useEffect(() => {
    if (step !== 2) return;
    const c = new AbortController();
    void api.personalBudget(c.signal).then(v => { if (!c.signal.aborted) setLimits(v.limits); }).catch(() => {});
    return () => c.abort();
  }, [step]);
  const [cardId, setCardId] = useState('fullstack');
  const card = CARDS.find((item) => item.id === cardId)!;
  const research = card.caps.includes('受控调研');
  const [name, setName] = useState(DEFAULT_NAMES.fullstack!);
  const [duty, setDuty] = useState(card.desc);
  const [chosen, setChosen] = useState<string[]>(initialProjectId ? [initialProjectId] : []);
  const projectIds = chosen.filter(id => projects.some(project => project.id === id));
  const [caps, setCaps] = useState<string[]>(card.caps);
  const [risk, setRisk] = useState<'ask' | 'ro'>('ask');
  const [trial, setTrial] = useState(true);
  const [available, setAvailable] = useState<Set<string>>();
  const [error, setError] = useState<string>();
  const [roleSkills, setRoleSkills] = useState<Record<string, string[]>>({});
  const [revisions, setRevisions] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ employee: V3Employee; problem: string }>();
  useEffect(() => {
    let active = true;
    void api.employeeTemplates().then(({templates}) => {
      if (!active) return;
      setRoleSkills(Object.fromEntries(templates.map(t => [t.id,t.skills])));
      setAvailable(new Set(templates.map(t => t.id)));
      setRevisions(Object.fromEntries(templates.map(t => [t.id,t.revision])));
    }).catch(() => {
      if (!active) return;
      setAvailable(new Set());
      setError('暂时无法读取可用岗位，请稍后重新打开。');
    });
    return () => { active = false; };
  }, []);
  const pick = (next: Card) => {
    setCardId(next.id); setRisk('ask'); setCaps([...next.caps]); setName(DEFAULT_NAMES[next.id] ?? '');
    setDuty(next.desc);
  };
  const permitted = (cap: string) => {
    const skill = SKILL_OF[cap];
    if (!skill || (cap === '方案设计' && card.id !== 'architect') || (card.id === 'tester' ? cap !== '写测试' : cap === '写测试')) return false;
    const allowed = roleSkills[card.templateId ?? ''];
    return allowed?.includes(skill) ?? false;
  };
  const selected = [...new Set(caps.filter(permitted).map(cap => SKILL_OF[cap]).filter((skill): skill is NonNullable<typeof skill> => Boolean(skill)))];
  const readOnly = selected.filter(skill => ONBOARDING_SKILLS.includes(skill));
  const canInspect = !research && readOnly.length > 0;
  const restricted = canInspect && risk === 'ro';
  const skills = restricted ? readOnly : selected;
  const submit = async () => {
    if (!name.trim() || !card.templateId) return;
    if (!skills.length) { setError('请至少保留一项当前岗位可用的能力'); return; }
    setBusy(true); setError(undefined);
    try {
      const { employee } = await api.createEmployee({ name: name.trim(), responsibility: duty.trim(), skills, projectIds, templateId: card.templateId, ...(revisions[card.templateId] ? { templateVersion: revisions[card.templateId] } : {}) });
      if (projectIds[0] && trial && canInspect) {
        if (!readyForProject(employee, projectIds[0])) {
          setDone({ employee, problem: '项目尚未就绪，请在员工档案中检查。' });
          return;
        }
        try { await post('/api/employees/' + encodeURIComponent(employee.id) + '/onboarding',{ projectId:projectIds[0] },true); }
        catch (problem) {
          // 体检与员工创建分别报告。
          setDone({ employee, problem: problem instanceof Error ? problem.message : '原因未知' });
          return;
        }
      }
      onCreated(employee);
    } catch (problem) { setError(problem instanceof Error ? problem.message : '创建失败'); }
    finally { setBusy(false); }
  };
  const steps = ['选岗位', '基本信息', '工作方式'];
  return (
    <div className="modal-bg">
      <div className="modal wz" role="dialog" aria-modal="true" aria-label="新建员工"><h2>新建员工</h2>
        <div className="wz-steps">{steps.map((label, i) => <span key={label} style={{ display: 'contents' }}>{i > 0 && <i />}<span className={i === step ? 'on' : i < step ? 'done' : ''}>{i < step ? '✓ ' : ''}{label}</span></span>)}</div>
        <div className="wz-body">
          {step === 0 && <><div className="tpl-grid">{CARDS.filter(item => item.id !== 'advisor' || available?.has('advisor')).map((item) => {
            const pending = item.id === 'scientist' && !available?.has('chief-scientist') ? '未启用检索' : item.pending ?? (!available ? '读取中' : item.templateId && !available.has(item.templateId) ? '当前不可用' : undefined);
            return <button key={item.id} type="button" className={['tpl', cardId === item.id ? 'on' : '', pending ? 'dim' : ''].filter(Boolean).join(' ')} disabled={Boolean(pending)} onClick={() => pick(item)}>
              <b>{item.name}</b>{pending && <span className="pill">{pending}</span>}<span>{item.desc}</span></button>;
          })}</div>
            <div className="tip">岗位模板预置了能力范围、技能和提示词，下一步可以改。</div></>}
          {step === 1 && <>
            <label className="fl">名字<input type="text" value={name} maxLength={40} onChange={(event) => setName(event.target.value)} /></label>
            <label className="fl">一句话职责<input type="text" value={duty} maxLength={200} onChange={(event) => setDuty(event.target.value)} /></label>
            <div className="fl">{`能力范围（来自「${card.name}」模板）`}{(research ? card.caps : CAPS).map((cap) => (
              <div key={cap} className="set-r"><span className="grow">{cap}</span>
                <button type="button" aria-label={cap} aria-pressed={permitted(cap) && caps.includes(cap)} className={permitted(cap) && caps.includes(cap) ? 'switch2 on' : 'switch2'} disabled={!permitted(cap)}
                  onClick={() => setCaps((list) => list.includes(cap) ? list.filter((item) => item !== cap) : [...list, cap])} /></div>))}</div>
            <div className="tip">下一步可选负责的项目，也可以先创建员工，单独聊一聊。</div>
          </>}
          {step === 2 && <>
            <div className="fl">负责项目（选填）{projects.length > 0 && <div className="ctx-chips">{projects.map(project => {
              const on = projectIds.includes(project.id);
              return <button type="button" key={project.id} className={on ? 'cchip on' : 'cchip'} role="checkbox" aria-checked={on}
                disabled={busy || (!on && projectIds.length >= 10)}
                onClick={() => setChosen(on ? projectIds.filter(id => id !== project.id) : [...projectIds, project.id])}>{project.name}{on && ' ✓'}</button>;
            })}</div>}</div>
            <div className="tiny">{projectIds.length ? '最多选 10 个。所选项目的成员可以看到这名员工。' : '暂不分配项目，仅你可见。创建后可私聊，之后在员工档案中分配项目。'}</div>
          </>}
          {step === 2 && research && <div className="tip">只在群聊和私聊中回答。检索词提交给项目配置的检索代理，回复附来源链接，不能接开发任务。</div>}
          {step === 2 && !research && <>
            <div className="set-r"><span className="grow">工作范围</span><span className="seg-mini">
              <button type="button" aria-pressed={!restricted} className={!restricted ? 'on' : ''} onClick={() => setRisk('ask')}>按所选能力</button>
              <button type="button" disabled={!canInspect} aria-pressed={restricted} className={restricted ? 'on' : ''} onClick={() => setRisk('ro')}>只读</button></span></div>
            <div className="tiny">{restricted ? '只保留评审和分析能力，不允许修改代码或发布。评审意见仍受项目权限约束。' : '风险操作遵循项目审批规则。'}</div>
            <div className="set-r"><span className="grow">我的并发上限</span><span className="chip">{limits ? limits.maxConcurrentWorkItems + ' 件' : '见预算设置'}</span></div>
            <div className="set-r"><span className="grow">我的每周工时上限</span><span className="chip">{limits ? limits.weeklyWallMs / 3_600_000 + ' 小时' : '见预算设置'}</span></div>
            {projectIds.length > 0 && <><div className="set-r"><span className="grow">上岗前先试用</span><button type="button" aria-label="上岗前先试用" disabled={!canInspect} aria-pressed={canInspect && trial} className={canInspect && trial ? 'switch2 on' : 'switch2'} onClick={() => setTrial(value => !value)} /></div>
            <div className="tip">{!canInspect ? '当前能力不支持提交只读报告，无法安排上岗体检。'
              : !trial ? '只创建员工，暂不派发体检任务。'
              : <>在「{projects.find(project => project.id === projectIds[0])?.name}」只读检查项目结构、约定和已有测试证据，列出缺口。不运行命令、不改文件。</>}</div></>}
          </>}
          {error && <div className="tiny" role="alert" style={{ color: 'var(--err)', marginTop: 8 }}>{error}</div>}
          {done && <div className="tiny" role="alert" style={{ color: 'var(--warn)', marginTop: 8 }}>{`员工已创建；上岗体检未能开始：${done.problem}`}</div>}
        </div>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
          {done ? <button type="button" className="btn ink" onClick={() => onCreated(done.employee)}>知道了</button> : <>
            <button type="button" className="btn" disabled={busy} onClick={() => step ? setStep(step - 1) : onClose()}>{step ? '上一步' : '取消'}</button>
            <button type="button" className="btn ink" disabled={busy || !card.templateId || !available?.has(card.templateId) || (step === 1 && !name.trim())} onClick={() => step < 2 ? setStep(step + 1) : void submit()}>{step < 2 ? '下一步' : projectIds.length ? '创建并上岗' : '创建员工'}</button></>}
        </div>
      </div>
    </div>
  );
}
