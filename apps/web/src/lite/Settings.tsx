import { browserRequestId } from '../browser-request-id';
import { useState } from 'react';
import type { ProjectCommand } from '@starmeta-ai/contracts/rd';
import { post, RdApiError } from '../studio/api';
import type { Connections, Project } from '../studio/types';
import { errorText } from '../v2/common';

const sections = [['project', '项目'], ['model', '模型连接'], ['kill', '紧急停用']] as const;
type Section = (typeof sections)[number][0];

function ErrorLine({ text }: { text: string }) {
  return <div className="lt-error" role="alert">{text}</div>;
}

type KnowledgeConfirmation = { kind: 'enable'; knowledgeBaseId: string } | { kind: 'unbind' };

function ProjectCard({ project, changed, notify, knowledgeConfigured }: {
  project: Project; changed: () => void; notify: (text: string) => void; knowledgeConfigured: boolean;
}) {
  const [baseBranch, setBaseBranch] = useState(project.baseBranch);
  const [conventionsText, setConventionsText] = useState(project.conventionsText ?? '');
  const [commands, setCommands] = useState<ProjectCommand[]>(project.commands ?? []);
  const [knowledgeId, setKnowledgeId] = useState(project.knowledge?.knowledgeBaseId ?? '');
  const [knowledgeConfirm, setKnowledgeConfirm] = useState<KnowledgeConfirmation | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const knowledge = project.knowledge ?? null;
  const bindKnowledge = (target: string | null, enabled: boolean, acknowledged = false) => {
    if (busy) return;
    setBusy(true); setError('');
    void post(`/api/projects/${encodeURIComponent(project.id)}/knowledge`, {
      expectedVersion: project.version, knowledgeBaseId: target, enabled,
      ...(acknowledged ? { acknowledgeExternalContent: true } : {}),
    }).then(() => {
      setKnowledgeConfirm(null);
      notify(target ? (enabled ? '知识库已保存；只对之后的新会话生效' : '知识库已停用') : '知识库已解绑');
      changed();
    }).catch((err: unknown) => {
      if (err instanceof RdApiError && err.status === 409) { setError('项目配置已变化，已刷新，请重新保存'); changed(); }
      else setError(errorText(err));
    }).finally(() => setBusy(false));
  };
  const enableKnowledge = () => {
    const target = knowledgeId.trim();
    if (!target) { setError('请输入知识库 ID'); return; }
    if (!knowledge?.externalContentAcknowledged || knowledge.knowledgeBaseId !== target) {
      setKnowledgeConfirm({ kind: 'enable', knowledgeBaseId: target }); return;
    }
    bindKnowledge(target, true);
  };
  const update = (index: number, change: Partial<ProjectCommand>) => setCommands((current) => current.map((command, position) => position === index ? { ...command, ...change } : command));
  const save = async () => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      await post(`/api/projects/${encodeURIComponent(project.id)}/config`, {
        expectedVersion: project.version, baseBranch: baseBranch.trim(), commands,
        ...(conventionsText !== (project.conventionsText ?? '') ? { conventionsText } : {}),
      });
      notify('已保存；只对之后的新会话生效');
      changed();
    } catch (err) {
      if (err instanceof RdApiError && err.status === 409) { setError('状态已变化，已刷新，请重新保存'); changed(); }
      else setError(errorText(err));
    } finally { setBusy(false); }
  };
  return <div className="lt-proj">
    <div className="lt-row"><b className="lt-grow">{project.name}</b></div>
    <dl className="lt-kv" style={{ marginTop: 8 }}>
      <dt>仓库</dt><dd className="lt-mono lt-ell">{project.displayHttpUrl || '仓库已在本地服务中配置'}</dd>
      <dt>约定来源</dt><dd>仓库内 <code>{project.conventionsRef || 'README.md'}</code> 及下方项目约定</dd>
      <dt>知识库</dt><dd>{knowledge ? `${knowledge.knowledgeBaseId} · ${knowledge.enabled ? '已启用' : '已停用'}` : '未绑定'}</dd>
      <dt>服务端连接</dt><dd>{knowledgeConfigured ? '已配置' : '未配置；绑定后会话会明确显示未使用知识库'}</dd>
    </dl>
    <label className="lt-field">项目约定<textarea className="lt-in" aria-label="项目约定" rows={2} maxLength={8000} placeholder="团队规范、禁止事项或目录约定（只对之后的新会话生效）"
      value={conventionsText} onChange={(event) => setConventionsText(event.target.value)} /></label>
    <label className="lt-field">知识库 ID<input className="lt-in lt-mono" aria-label="知识库 ID" maxLength={200}
      value={knowledgeId} onChange={(event) => setKnowledgeId(event.target.value)} /></label>
    <div className="lt-acts">
      <button className="lt-btn pri" disabled={busy || !knowledgeId.trim()} onClick={enableKnowledge}>{knowledge ? '保存并启用' : '绑定并启用'}</button>
      {knowledge?.enabled && <button className="lt-btn" disabled={busy}
        onClick={() => bindKnowledge(knowledge.knowledgeBaseId, false)}>停用</button>}
      {knowledge && <button className="lt-btn ghost" disabled={busy}
        onClick={() => setKnowledgeConfirm({ kind: 'unbind' })}>解绑</button>}
    </div>
    <div className="lt-hint">星伴只在会话开始时只读检索，并冻结命中来源和内容。文档上传、切片与管理在 AgentKit 控制台完成；停用/解绑后，需要继续执行的旧会话会要求新开会话。</div>
    <label className="lt-field">基线分支<input className="lt-in lt-mono" value={baseBranch} onChange={(event) => setBaseBranch(event.target.value)} /></label>
    <div className="lt-field">验证命令</div>
    {commands.map((command, index) => <div className="lt-cmd" key={command.id}>
      <div className="lt-cmd-head"><span className="lt-chip lt-grow">{command.id}</span>
        <label className="lt-chip"><input type="checkbox" checked={command.required} onChange={(event) => update(index, { required: event.target.checked })} /> 必需</label>
        <button className="lt-btn ghost" onClick={() => setCommands(commands.filter((_, position) => position !== index))}>移除</button>
      </div>
      <input className="lt-in lt-mono" aria-label={`验证命令 ${index + 1}`} value={command.command} onChange={(event) => update(index, { command: event.target.value })} />
    </div>)}
    <div className="lt-acts" style={{ marginTop: 8 }}>
      <button className="lt-btn" onClick={() => setCommands([...commands, { id: `check-${commands.length + 1}`, kind: 'test', command: '', required: true, cwd: '.', timeoutMs: 30_000, resultFormat: 'exit_code' }])}>添加命令</button>
      <button className="lt-btn pri" disabled={busy || !baseBranch.trim() || commands.some((command) => !command.id.trim() || !command.command.trim())} onClick={() => void save()}>保存</button>
    </div>
    <div className="lt-hint">本地只支持单进程命令。带管道、<code>&amp;&amp;</code> 或需要派生进程的命令（例如 npm、pnpm 脚本）会被拒绝，并在交付里写明没有测试结论。</div>
    {error && <ErrorLine text={error} />}
    {knowledgeConfirm && <div className="lt-mbg open" onClick={(event) => { if (event.target === event.currentTarget) setKnowledgeConfirm(null); }}>
      <div className="lt-modal" role="dialog" aria-modal="true" aria-label={knowledgeConfirm.kind === 'enable' ? '确认知识库数据出域' : '确认解绑知识库'}>
        <h1 style={{ fontSize: 15 }}>{knowledgeConfirm.kind === 'enable' ? '启用外部知识库？' : '解绑知识库？'}</h1>
        <p className="lt-fg3 lt-sm">{knowledgeConfirm.kind === 'enable'
          ? `之后的新会话会把任务目标和检索查询发送到外部 AgentKit 知识库，并把命中来源与内容保存在本机会话证据中。凭证只保存在服务端。`
          : '之后的新会话不再检索该知识库；已有知识快照会作为历史证据保留，不能被改写。'}</p>
        <div className="lt-mfoot">
          <button className="lt-btn ghost" onClick={() => setKnowledgeConfirm(null)}>取消</button>
          <button className="lt-btn pri" disabled={busy} onClick={() => {
            if (knowledgeConfirm.kind === 'enable') bindKnowledge(knowledgeConfirm.knowledgeBaseId, true, true);
            else bindKnowledge(null, false);
          }}>{knowledgeConfirm.kind === 'enable' ? '确认启用' : '确认解绑'}</button>
        </div>
      </div>
    </div>}
  </div>;
}

export function Settings({ tab, connections, projects, changed, notify }: {
  tab?: string;
  connections: Connections | null;
  projects: Project[] | null;
  changed: () => void;
  notify: (text: string) => void;
}) {
  const section: Section = sections.some(([key]) => key === tab) ? tab as Section : 'project';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [addingProject, setAddingProject] = useState(false);
  const [newPrjName, setNewPrjName] = useState('');
  const [newPrjPath, setNewPrjPath] = useState('');
  const [newPrjBranch, setNewPrjBranch] = useState('main');
  const createNewProject = async () => {
    if (busy || !newPrjName.trim() || !newPrjPath.trim()) return;
    setBusy(true); setError('');
    try {
      await post('/api/projects', { requestId: browserRequestId(), name: newPrjName.trim(), repoPath: newPrjPath.trim(), baseBranch: newPrjBranch.trim() || 'main' });
      setAddingProject(false); setNewPrjName(''); setNewPrjPath('');
      notify('已接入新仓库');
      changed();
    } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  };
  const killSwitch = Boolean(connections?.killSwitch);
  const toggleKill = async () => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      await post('/api/settings/kill-switch', { enabled: !killSwitch });
      notify(killSwitch ? '已关闭紧急停用' : '紧急停用已开启');
      changed();
    } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  };
  return <div className="lt-wrap">
    <h1>设置</h1>
    <div className="lt-setl">
      <nav aria-label="设置">{sections.map(([key, label]) => <a key={key} className={section === key ? 'on' : ''} href={`#/settings/${key}`}>{label}</a>)}</nav>
      <div>
        {section === 'project' && <>
          {projects === null ? <><ErrorLine text="项目读取失败。" /><button className="lt-btn" onClick={() => changed()}>重试</button></>
            : <>
              {projects.length === 0 ? <div className="lt-empty">尚未接入项目。</div>
                : projects.map((project) => <ProjectCard key={`${project.id}:${project.version}`} project={project}
                  changed={changed} notify={notify} knowledgeConfigured={connections?.knowledge?.configured === true} />)}
              <div style={{ marginTop: 12 }}>
                {!addingProject ? <button className="lt-btn" onClick={() => setAddingProject(true)}>接入本地仓库</button>
                  : <div className="lt-proj">
                    <b>接入本地仓库</b>
                    <label className="lt-field">项目名称<input className="lt-in" aria-label="新项目名称" value={newPrjName} onChange={(e) => setNewPrjName(e.target.value)} /></label>
                    <label className="lt-field">本地路径<input className="lt-in lt-mono" aria-label="新项目本地路径" value={newPrjPath} onChange={(e) => setNewPrjPath(e.target.value)} /></label>
                    <label className="lt-field">基线分支<input className="lt-in lt-mono" aria-label="新项目基线分支" value={newPrjBranch} onChange={(e) => setNewPrjBranch(e.target.value)} /></label>
                    <div className="lt-acts">
                      <button className="lt-btn pri" disabled={busy || !newPrjName.trim() || !newPrjPath.trim()} onClick={() => void createNewProject()}>确认接入</button>
                      <button className="lt-btn ghost" onClick={() => setAddingProject(false)}>取消</button>
                    </div>
                    {error && <ErrorLine text={error} />}
                  </div>}
              </div>
            </>}
        </>}
        {section === 'model' && <>
          {connections === null ? <ErrorLine text="连接状态读取失败。" />
            : <dl className="lt-kv">
              <dt>状态</dt><dd><span className="lt-st"><span className={`lt-dot ${connections.modelProxy?.configured ? 'ok' : ''}`} />{connections.modelProxy?.configured ? '已配置' : '未配置'}</span></dd>
              <dt>模型</dt><dd>{connections.modelProxy?.name ?? '未配置'}</dd>
              <dt>数据去向</dt><dd>运行时会把会话目标、计划和读取到的代码内容发给已配置的模型服务。凭证只保存在本机服务端，不进入模型输入、工作区和界面。业务状态、会话记录和审计留在本机 SQLite。</dd>
            </dl>}
          {connections?.runtime === 'fake' && <p className="lt-note">当前是模拟运行，不会调用模型。</p>}
        </>}
        {section === 'kill' && <>
          <div className="lt-row" style={{ alignItems: 'flex-start', gap: 14 }}>
            <div className="lt-grow"><b>紧急停用</b>
              <div className="lt-fg3 lt-sm" style={{ marginTop: 2 }}>开启后停止全部会话，不再接新会话，也不能批准闸门。1 分钟内生效。</div>
            </div>
            <button className={`lt-toggle${killSwitch ? ' on' : ''}`} role="switch" aria-checked={killSwitch} aria-label="紧急停用" disabled={busy || connections === null} onClick={() => setConfirm(true)} />
          </div>
          {connections === null && <ErrorLine text="连接状态读取失败，暂时不能操作紧急停用。" />}
          {error && <ErrorLine text={error} />}
        </>}
      </div>
    </div>
    {confirm && <div className="lt-mbg open" onClick={(event) => { if (event.target === event.currentTarget) setConfirm(false); }}>
      <div className="lt-modal" role="dialog" aria-modal="true" aria-label={killSwitch ? '关闭紧急停用' : '开启紧急停用'}>
        <h1 style={{ fontSize: 15 }}>{killSwitch ? '关闭紧急停用？' : '开启紧急停用？'}</h1>
        <p className="lt-fg3 lt-sm">{killSwitch ? '关闭后可以重新接新会话和批准闸门。' : '进行中和等待你处理的会话都会停止，之后不再接新会话，也不能批准闸门。'}</p>
        <div className="lt-mfoot">
          <button className="lt-btn ghost" onClick={() => setConfirm(false)}>取消</button>
          <button className="lt-btn pri" disabled={busy} onClick={() => { setConfirm(false); void toggleKill(); }}>{killSwitch ? '关闭' : '开启'}</button>
        </div>
      </div>
    </div>}
  </div>;
}
