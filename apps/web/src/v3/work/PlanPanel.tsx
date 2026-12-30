import { TaskText, markdownText } from '../Markdown';
import { gateRuleLabel, memoryScopeLabel } from '../copy';
import type { V3Session } from '../types';
import { DefinitionList, Section } from '../ui';

export function PlanPanel({ session }: { session: V3Session }) {
  const plan = session.plan;
  if (!plan) return <div className="v3-empty">还没发出工作计划。</div>;
  const authorization = plan.authorization;
  return (
    <div className="v3-plan">
      <p className="v3-muted">平台按阶段推进：{plan.progress?.phase === 'understanding' ? '理解中' : plan.progress?.phase === 'verifying' ? '验证中' : plan.progress?.phase === 'publishing' ? '发布中' : '执行中'}</p>
      <ol className="v3-steps">
        {plan.stages.map((stage, index) => (
          <li key={`${stage.name}-${index}`} className="v3-step"><span className="v3-step-index">{index + 1}</span><div className="v3-grow">{markdownText(stage.name)}{stage.detail && <TaskText text={stage.detail}/>}</div></li>
        ))}
      </ol>
      <Section title="授权范围">
        <DefinitionList items={[
          { label: '可直接做', value: authorization?.allowedPaths.join('、') || '—' },
          { label: '需要确认', value: (plan.extras?.riskyActions ?? []).map((action) => gateRuleLabel[action.ruleId] ?? action.ruleId).join('、') || '—' },
          { label: '不能做', value: (plan.forbidden ?? []).join('、') || '—' },
        ]} />
      </Section>
      <Section title="已应用的记忆">
        {(session.session.memories ?? []).length === 0 ? <p className="v3-tiny">没有已应用的记忆。</p> : (
          <ul className="v3-rows">{session.session.memories!.map((memory) => <li key={memory.id} className="v3-row"><TaskText text={memory.text}/><span className="v3-tiny">{memoryScopeLabel[memory.scope] ?? '范围未知'}</span></li>)}</ul>
        )}
      </Section>
      {(plan.extras?.assumptions ?? []).length > 0 && <Section title="计划假设"><ul className="v3-rows">{plan.extras!.assumptions!.map((assumption) => <li key={assumption} className="v3-row"><TaskText text={assumption}/></li>)}</ul></Section>}
    </div>
  );
}
