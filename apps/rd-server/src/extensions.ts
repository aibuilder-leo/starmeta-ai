import { ErrorCodes, RdError } from '@starmeta-ai/contracts/rd';

/** RBAC、IM、小组编排只留扩展口；知识检索使用独立的服务端适配器。 */
export interface RbacPort {
  check(action: string): Promise<never>;
}

export interface ImPort {
  notify(taskId: string, text: string): Promise<never>;
}

export interface TeamPort {
  delegate(taskId: string): Promise<never>;
}

function reserved(name: string): Promise<never> {
  return Promise.reject(new RdError(ErrorCodes.unauthorized_action, `${name}将在后续版本接入`));
}

export const reservedPorts = {
  rbac: { check: () => reserved('权限策略') } satisfies RbacPort,
  im: { notify: () => reserved('IM') } satisfies ImPort,
  team: { delegate: () => reserved('小组编排') } satisfies TeamPort,
};
