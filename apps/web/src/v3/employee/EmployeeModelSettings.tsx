import { useEffect, useState } from 'react';
import { MAX_EMPLOYEE_OUTPUT_TOKENS, type EmployeeModelChoice, type EmployeeModelView } from '@starmeta-ai/contracts/rd/browser';
import { api } from '../api';
import './employee-model.css';

const describe = (error: unknown) => error instanceof Error ? error.message : '请求失败，请稍后重试';
const defaults: EmployeeModelChoice = { model: null, reasoning: 'default', maxTokens: null };

export function EmployeeModelSettings({ id, onSave }: { id: string; onSave: (version: number) => void }) {
  const [view, setView] = useState<EmployeeModelView | null>();
  const [form, setForm] = useState<EmployeeModelChoice>(defaults);
  const [busy, setBusy] = useState<'save' | 'test'>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let stale = false;
    setError(''); setNotice(''); setView(undefined);
    void api.employeeModel(id).then(data => {
      if (!stale) { setView(data); setForm(data?.choice ?? defaults); }
    }).catch(reason => { if (!stale) setError(describe(reason)); });
    return () => { stale = true; };
  }, [id, reload]);

  const chosen = form.model ?? view?.defaultModel;
  const reasoning = chosen && view?.reasoningModels.includes(chosen);
  const unavailable = view && chosen && !view.models.includes(chosen);
  const changed = view && JSON.stringify(view.choice) !== JSON.stringify(form);
  const invalid = unavailable || (form.reasoning !== 'default' && !reasoning)
    || (form.maxTokens !== null && (form.maxTokens < 512 || form.maxTokens > (view?.ceiling ?? 0)));
  const update = (next: Partial<EmployeeModelChoice>) => {
    setError(''); setNotice(''); setForm({ ...form, ...next });
  };
  async function submit(action: 'save' | 'test') {
    if (!view?.editable || busy || invalid) return;
    setBusy(action); setError(''); setNotice('');
    try {
      if (action === 'save') {
        const saved = await api.setEmployeeModel(id, view.version, form);
        setView(saved); setForm(saved.choice); onSave(saved.version);
        setNotice('已保存。下次对话和新任务将使用这组配置。');
      } else {
        const result = await api.testEmployeeModel(id, view.version, form);
        setNotice('已收到 ' + result.model + ' 的回复。' + (changed ? '修改尚未保存。' : ''));
      }
    } catch (reason) { setError(describe(reason)); }
    finally { setBusy(undefined); }
  }
  return <section className="emp-model" aria-label="模型配置">
    <div className="emp-model-head"><strong>模型配置</strong>
      {view && <span>{view.platformManaged ? '平台统一设置' : view.choice.model ? '单独指定' : '跟随平台'}</span>}</div>
    {view === null && <small>当前环境未连接真实模型。</small>}
    {view === undefined && !error && <small role="status">正在读取可用模型…</small>}
    {view && <>
      <label>使用模型
        <select value={form.model ?? ''} disabled={!!busy || !view.editable}
          onChange={e => update({ model: e.target.value || null, reasoning: 'default' })}>
          <option value="">平台默认 · {view.defaultModel}</option>
          {unavailable && <option value={form.model!}>已下线 · {form.model}</option>}
          {view.models.map(name => <option key={name} value={name}>{name}</option>)}
        </select>
      </label>
      {view.models.length === 1 && <small>平台当前只接入了一个模型。</small>}
      <div className="emp-model-pair">
        <label>推理强度
          <select disabled={!reasoning || !!busy || !view.editable} value={form.reasoning}
            onChange={e => update({ reasoning: e.target.value as EmployeeModelChoice['reasoning'] })}>
            <option value="default">模型默认</option><option value="low">低</option>
            <option value="medium">中</option><option value="high">高</option>
            {form.reasoning === 'max' && <option value="max">最高 (max)</option>}
          </select>
        </label>
        <label>每次输出上限
          <select disabled={!!busy || !view.editable} value={form.maxTokens ?? ''}
            onChange={e => update({ maxTokens: Number(e.target.value) || null })}>
            <option value="">平台默认</option>
            {[...new Set([1024, 2048, 4096, 8192, 16384, 32768, 65536, MAX_EMPLOYEE_OUTPUT_TOKENS, ...(form.maxTokens ? [form.maxTokens] : [])])]
              .filter(n => n <= view.ceiling || n === form.maxTokens).sort((a,b) => a-b)
              .map(n => <option key={n} value={n}>{n} token</option>)}
          </select>
        </label>
      </div>
      {invalid && <small role="alert">当前配置已不可用，请重新选择或恢复默认。</small>}
      <small>{view.platformManaged ? '私聊、群内回复和新任务使用平台指定的模型与推理强度。已有任务沿用原配置。' :
        view.editable ? '私聊、群内回复和新任务生效。进行中的任务沿用原配置。测试会产生一次模型调用。' :
        '只有平台管理员或负责该员工全部项目的人可以修改。'}</small>
      {view.editable && <div className="emp-model-actions">
        <button type="button" disabled={!!busy} onClick={() => update(defaults)}>恢复默认</button>
        <button type="button" disabled={!!busy || !!invalid} onClick={() => void submit('test')}>{busy === 'test' ? '测试中…' : '测试连接'}</button>
        <button type="button" disabled={!!busy || !changed || !!invalid} onClick={() => void submit('save')}>{busy === 'save' ? '保存中…' : '保存模型'}</button>
      </div>}
    </>}
    {notice && <small role="status">{notice}</small>}
    {error && <small role="alert">{error} <button type="button" onClick={() => setReload(n => n + 1)}>重新读取</button></small>}
  </section>;
}
