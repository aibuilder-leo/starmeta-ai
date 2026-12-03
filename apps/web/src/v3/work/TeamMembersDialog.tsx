import { useEffect, useState } from 'react';
import { api } from '../api';
import type { V3Employee, V3Session } from '../types';
import { Button, Dialog } from '../ui';

export function TeamMembersDialog({ open, session, onClose, onSaved, notify }: {
  open: boolean; session: V3Session; onClose: () => void; onSaved: () => void; notify: (message: string) => void;
}) {
  const [employees, setEmployees] = useState<V3Employee[]>([]);
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    const existing = ((session.session as unknown as { team?: { members?: Array<{ employeeId: string; role: string; duty: string }> } } | null)?.team?.members ?? [])
      .filter((m) => m.role === 'member');
    const map: Record<string, string> = {};
    for (const m of existing) map[m.employeeId] = m.duty || '协作验证与评审';
    setSelected(map);
    api.employees().then((res) => setEmployees(res.employees.filter((e) => e.id !== session.task.employeeId && e.state === 'ready'))).catch(() => setEmployees([]));
  }, [open, session]);
  const save = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const members = Object.entries(selected).map(([employeeId, duty]) => ({ employeeId, duty: duty.trim() || '协作开发与验证' }));
      await api.setTeam(session.task.id, { expectedVersion: session.task.version, members });
      notify(members.length ? '已更新团队协作配置' : '已移除协作成员');
      onSaved();
    } catch (err) {
      notify(err instanceof Error ? err.message : '保存团队失败');
    } finally { setBusy(false); }
  };
  return (
    <Dialog open={open} title="拉人协作 / 调整成员" onClose={onClose} testId="team-members-dialog">
      <div className="v3-form">
        {employees.length === 0 ? <p className="v3-muted">当前没有其他在线员工可加入协作（可先在侧栏新建员工）。</p> : employees.map((emp) => {
          const checked = Object.hasOwn(selected, emp.id);
          return (
            <div key={emp.id} className="v3-stack">
              <label className="v3-check">
                <input type="checkbox" checked={checked} onChange={(e) => {
                  const next = { ...selected };
                  if (e.target.checked) next[emp.id] = '负责独立验证与代码互审';
                  else delete next[emp.id];
                  setSelected(next);
                }} />
                <span>{emp.name}（{emp.skillLabel || '综合'}）</span>
              </label>
              {checked && <input value={selected[emp.id] ?? ''} placeholder="分工说明" onChange={(e) => setSelected({ ...selected, [emp.id]: e.target.value })} />}
            </div>
          );
        })}
        <p className="v3-tiny">每名成员拥有独立沙箱且互不可见；最终由主责员工统一合并交付一份成果。</p>
        <div className="v3-dialog-actions">
          <Button onClick={onClose}>取消</Button>
          <Button kind="primary" disabled={busy} onClick={() => void save()} testId="team-members-submit">保存团队</Button>
        </div>
      </div>
    </Dialog>
  );
}
