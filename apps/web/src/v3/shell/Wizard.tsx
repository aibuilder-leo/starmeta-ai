import { useEffect, useState } from 'react';
import { oidcMode } from '../../rd-transport';
import { post } from '../http';
import { api } from '../api';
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
/** 界面能力 → 现有能力范围；方案设计与写测试暂无独立能力，随岗位模板生效。 */
const SKILL_OF: Record<string, 'code' | 'review' | 'observe' | 'release' | 'research' | null> = {
  '写代码并提 PR': 'code', 评审: 'review', 问题分析: 'observe', 非生产发布: 'release', 方案设计: 'observe', 写测试: 'code', 受控调研: 'research',
};
const ONBOARDING_GOAL = '上岗体检：阅读项目结构与约定，运行项目登记的测试命令，不修改任何文件。汇报：能否读懂项目结构、测试是否通过、是否遵守只读范围、发现的缺口。';

export function Wizard({ projects, onClose, onCreated }: {
  projects: Project[]; onClose: () => void; onCreated: (employee: V3Employee) => void;
}) {
  const [step, setStep] = useState(0);
  const [cardId, setCardId] = useState('fullstack');
  const card = CARDS.find((item) => item.id === cardId)!;
  const research = card.caps.includes('受控调研');
  const [name, setName] = useState(DEFAULT_NAMES.fullstack!);
  const [duty, setDuty] = useState(`负责 ${projects[0]?.name ?? '项目'} 的写代码`);
  const [projectIds, setProjectIds] = useState<string[]>(projects[0] ? [projects[0].id] : []);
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
    void Promise.allSettled([api.employeeTemplates(), ...(oidcMode ? [] : [api.templates()])]).then(results => {
      if (!active) return;
      const entries = results.flatMap(result => result.status === 'fulfilled' ? result.value.templates.map(t => ({ id: t.id, revision: 'revision' in t ? t.revision : t.version })) : []);
      const roles = results[0];
      if (roles?.status === 'fulfilled') setRoleSkills(Object.fromEntries(roles.value.templates.flatMap(t => 'skills' in t ? [[t.id, t.skills]] : [])));
      setAvailable(new Set(entries.map(t => t.id)));
      setRevisions(Object.fromEntries(entries.reverse().map(t => [t.id,t.revision])));
    });
    return () => { active = false; };
  }, []);
  const pick = (next: Card) => {
    setCardId(next.id); setCaps([...next.caps]); setName(DEFAULT_NAMES[next.id] ?? '');
    setDuty(`负责 ${projects.find((item) => item.id === projectIds[0])?.name ?? projects[0]?.name ?? '项目'} 的${next.desc.split('、')[0]}`);
  };
  const permitted = (cap: string) => {
    const skill = SKILL_OF[cap];
    if (!skill || (cap === '方案设计' && card.id !== 'architect') || (card.id === 'tester' ? cap !== '写测试' : cap === '写测试')) return false;
    const allowed = roleSkills[card.templateId ?? ''];
    return allowed ? allowed.includes(skill) : card.caps.includes(cap);
  };
  const submit = async () => {
    const skills = [...new Set((!research && risk === 'ro' ? caps.filter((cap) => cap === '评审' || cap === '问题分析') : caps).filter(permitted).map((cap) => SKILL_OF[cap]).filter((skill): skill is NonNullable<typeof skill> => Boolean(skill)))];
    if (!name.trim() || !projectIds.length || !card.templateId) return;
    if (!skills.length) { setError('请至少保留一项当前岗位可用的能力'); return; }
    setBusy(true); setError(undefined);
    try {
      const { employee } = await api.createEmployee({ name: name.trim(), responsibility: duty.trim(), skills, projectIds, templateId: card.templateId, ...(revisions[card.templateId] ? { templateVersion: revisions[card.templateId] } : {}) });
      if (trial && !research) {
        try { if (oidcMode) await post('/api/employees/' + encodeURIComponent(employee.id) + '/onboarding',{ projectId: projectIds[0] },true);
          else await api.createSession({ goal: ONBOARDING_GOAL, projectId: projectIds[0]!, employeeId: employee.id, workKind: 'analysis' }); }
        catch (problem) {
          // 体检派发失败不回滚员工创建，但要让人知道原因（例如项目还没有登记监控或日志系统）。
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
      <div className="modal wz" role="dialog" aria-label="新建员工"><h3>新建员工</h3>
        <div className="wz-steps">{steps.map((label, i) => <span key={label} style={{ display: 'contents' }}>{i > 0 && <i />}<span className={i === step ? 'on' : i < step ? 'done' : ''}>{i < step ? '✓ ' : ''}{label}</span></span>)}</div>
        <div className="wz-body">
          {step === 0 && <><div className="tpl-grid">{CARDS.filter(item => item.id !== 'advisor' || available?.has('advisor')).map((item) => {
            const pending = item.id === 'scientist' && !available?.has('chief-scientist') ? '未启用检索' : item.pending ?? (!available ? '读取中' : item.templateId && !available.has(item.templateId) ? '即将上线' : undefined);
            return <button key={item.id} type="button" className={['tpl', cardId === item.id ? 'on' : '', pending ? 'dim' : ''].filter(Boolean).join(' ')} disabled={Boolean(pending)} onClick={() => pick(item)}>
              <b>{item.name}</b>{pending && <span className="pill">{pending}</span>}<span>{item.desc}</span></button>;
          })}</div>
            <div className="tip">岗位模板预置了能力范围、技能和提示词，下一步可以改。</div></>}
          {step === 1 && <>
            <label className="fl">名字<input type="text" value={name} maxLength={40} onChange={(event) => setName(event.target.value)} /></label>
            <label className="fl">一句话职责<input type="text" value={duty} maxLength={200} onChange={(event) => setDuty(event.target.value)} /></label>
            <div className="fl">负责项目<div className="ctx-chips">{projects.map((project) => {
              const on = projectIds.includes(project.id);
              return <span key={project.id} className={on ? 'cchip on' : 'cchip'} role="checkbox" aria-checked={on} tabIndex={0} onClick={() => setProjectIds((ids) => on ? ids.filter((id) => id !== project.id) : [...ids, project.id])}>{on ? `${project.name} ✓` : project.name}</span>;
            })}</div></div>
            <div className="fl">{`能力范围（来自「${card.name}」模板）`}{(research ? card.caps : CAPS).map((cap) => (
              <div key={cap} className="set-r"><span className="grow">{cap}</span>
                <button type="button" aria-label={cap} aria-pressed={caps.includes(cap)} className={caps.includes(cap) ? 'switch2 on' : 'switch2'} disabled={!permitted(cap)}
                  onClick={() => setCaps((list) => list.includes(cap) ? list.filter((item) => item !== cap) : [...list, cap])} /></div>))}</div>
            <div className="fl">接入知识<div className="ctx-chips">{projects.filter((project) => projectIds.includes(project.id)).map((project) => <span key={project.id} className="cchip">{`${project.name} 代码库`}</span>)}<span className="cchip">＋</span></div></div>
          </>}
          {step === 2 && research && <div className="tip">只在群聊和私聊中回答。检索词提交给项目配置的检索代理，回复附来源链接，不能接开发任务。</div>}
          {step === 2 && !research && <>
            <div className="set-r"><span className="grow">遇到风险操作（改依赖、迁移、删除）</span><span className="seg-mini">
              <button type="button" className={risk === 'ask' ? 'on' : ''} onClick={() => setRisk('ask')}>先问我</button>
              <button type="button" className={risk === 'ro' ? 'on' : ''} onClick={() => setRisk('ro')}>只读</button></span></div>
            <div className="set-r"><span className="grow">同时最多接</span><span className="chip">2 件</span></div>
            <div className="set-r"><span className="grow">每周用量上限</span><span className="chip">30 小时</span></div>
            <div className="set-r"><span className="grow">上岗前先试用</span><button type="button" aria-label="上岗前先试用" aria-pressed={trial} className={trial ? 'switch2 on' : 'switch2'} onClick={() => setTrial((value) => !value)} /></div>
            <div className="tip">试用：先在负责的真实项目上跑一个只读小任务做“上岗体检”（能否读懂项目、跑通测试、遵守范围），通过后再接正式任务。</div>
          </>}
          {error && <div className="tiny" role="alert" style={{ color: 'var(--err)', marginTop: 8 }}>{error}</div>}
          {done && <div className="tiny" role="alert" style={{ color: 'var(--warn)', marginTop: 8 }}>{`员工已创建；上岗体检未能开始：${done.problem}`}</div>}
        </div>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
          {done ? <button type="button" className="btn ink" onClick={() => onCreated(done.employee)}>知道了</button> : <>
            <button type="button" className="btn" onClick={() => step ? setStep(step - 1) : onClose()}>{step ? '上一步' : '取消'}</button>
            <button type="button" className="btn ink" disabled={busy || !card.templateId || !available?.has(card.templateId) || (step === 1 && (!name.trim() || !projectIds.length))} onClick={() => step < 2 ? setStep(step + 1) : void submit()}>{step < 2 ? '下一步' : '创建并上岗'}</button></>}
        </div>
      </div>
    </div>
  );
}
