import { randomUUID } from 'node:crypto';
import type { WorkstationState } from '@starmeta-ai/contracts/rd';

/**
 * 拉起工位时由控制面提供的规格。只含非敏感的岗位与项目标识：
 * 凭证、账号口令和真实地址永远不进工位规格。
 */
export interface WorkstationSpec {
  name: string;
  templateId: string;
  projectIds: string[];
}

export interface WorkstationEnsureResult {
  remoteRef: string;
  state: WorkstationState;
}

export interface WorkstationStatus {
  state: WorkstationState;
  lastSeenAt: string;
}

/**
 * 工位提供方（技术方案 5.3）。实现可以是模拟提供方，也可以是后续准入的云端
 * AgentKit；不可用时必须抛错，由控制面把员工置为 `needs_setup` 并在原记录重试，
 * 不允许回退到无工位的本机执行。
 */
export interface WorkstationProvider {
  readonly id: 'fake' | 'agentkit';
  /** 幂等：同一员工重复调用返回同一工位；失败必须抛出 WorkstationError。 */
  ensure(employeeId: string, spec: WorkstationSpec): Promise<WorkstationEnsureResult>;
  status(remoteRef: string): Promise<WorkstationStatus>;
  stop(remoteRef: string): Promise<{ confirmed: boolean }>;
}

export type WorkstationErrorCode = 'workstation_unavailable' | 'workstation_not_found' | 'workstation_stop_unconfirmed';

/** 提供方错误的可识别形式；控制面只记录失败步骤与非敏感说明。 */
export class WorkstationError extends Error {
  constructor(readonly code: WorkstationErrorCode, message: string) {
    super(message);
    this.name = 'WorkstationError';
  }
}

/** 模拟提供方的故障注入开关（回归用，不接真实云电脑）。 */
export type FakeWorkstationFault = 'ensure' | 'status' | 'stop' | 'offline';

interface FakeWorkstationRecord {
  employeeId: string;
  remoteRef: string;
  state: WorkstationState;
  spec: WorkstationSpec;
  lastSeenAt: string;
}

export interface FakeWorkstationOptions {
  now?: () => string;
  /** 初始即注入的故障；测试也可在运行中调用 setFault。 */
  faults?: readonly FakeWorkstationFault[];
}

/**
 * 本机模拟工位：只在进程内存里保存工位记录，不启动真实云电脑。
 * `ensure` 按员工幂等（同一员工永远得到同一 remoteRef），`status` 对未知工位
 * 返回 `offline`（对账语义），`stop` 确认释放。
 */
export class FakeWorkstationProvider implements WorkstationProvider {
  readonly id = 'fake' as const;
  private readonly workstations = new Map<string, FakeWorkstationRecord>();
  private readonly faults = new Set<FakeWorkstationFault>();
  private readonly now: () => string;

  constructor(options: FakeWorkstationOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    for (const fault of options.faults ?? []) this.faults.add(fault);
  }

  /** 打开/关闭单个故障；`offline` 让 status 返回离线。 */
  setFault(fault: FakeWorkstationFault, enabled = true): void {
    if (enabled) this.faults.add(fault);
    else this.faults.delete(fault);
  }

  async ensure(employeeId: string, spec: WorkstationSpec): Promise<WorkstationEnsureResult> {
    if (this.faults.has('ensure')) throw new WorkstationError('workstation_unavailable', '工位提供方不可用，未拉起工位');
    const existing = this.findByEmployee(employeeId);
    const at = this.now();
    const record: FakeWorkstationRecord = existing
      ? { ...existing, state: 'online', spec, lastSeenAt: at }
      : { employeeId, remoteRef: `fake-ws-${randomUUID()}`, state: 'online', spec, lastSeenAt: at };
    this.workstations.set(record.remoteRef, record);
    return { remoteRef: record.remoteRef, state: record.state };
  }

  async status(remoteRef: string): Promise<WorkstationStatus> {
    if (this.faults.has('status')) throw new WorkstationError('workstation_unavailable', '工位状态不可读');
    const record = this.workstations.get(remoteRef);
    if (!record) return { state: 'offline', lastSeenAt: this.now() };
    return { state: this.faults.has('offline') ? 'offline' : record.state, lastSeenAt: record.lastSeenAt };
  }

  async stop(remoteRef: string): Promise<{ confirmed: boolean }> {
    if (this.faults.has('stop')) throw new WorkstationError('workstation_stop_unconfirmed', '工位释放未确认');
    const record = this.workstations.get(remoteRef);
    if (!record) return { confirmed: true };
    this.workstations.set(remoteRef, { ...record, state: 'stopped', lastSeenAt: this.now() });
    return { confirmed: true };
  }

  private findByEmployee(employeeId: string): FakeWorkstationRecord | undefined {
    return [...this.workstations.values()].find((record) => record.employeeId === employeeId);
  }
}
