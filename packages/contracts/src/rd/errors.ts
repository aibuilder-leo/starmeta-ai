/** 研发数字员工控制面的稳定错误码。 */

export const ErrorCodes = {
  validation: 'validation',
  review_target_repository_mismatch: 'review_target_repository_mismatch',
  review_target_unverifiable: 'review_target_unverifiable',
  auth_required: 'auth_required',
  forbidden: 'forbidden',
  not_found: 'not_found',
  conflict: 'conflict',
  version_conflict: 'version_conflict',
  idempotency_conflict: 'idempotency_conflict',
  not_ready: 'not_ready',
  project_required: 'project_required',
  text_required: 'text_required',
  assignment_invalid: 'assignment_invalid',
  start_failed: 'start_failed',
  unauthorized_action: 'unauthorized_action',
  fenced: 'fenced',
  budget_exhausted: 'budget_exhausted',
  simulated_forbidden: 'simulated_forbidden',
  illegal_transition: 'illegal_transition',
  illegal_edge: 'illegal_edge',
  lock_held: 'lock_held',
  plan_not_confirmed: 'plan_not_confirmed',
  /** 全部必需系统都读取失败：工作项失败并写固定文案“没有结论”。 */
  observe_unavailable: 'observe_unavailable',
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

export class RdError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'RdError';
    this.code = code;
    this.details = details;
  }
}

export function httpStatusFor(code: ErrorCode): number {
  switch (code) {
    case 'not_found':
      return 404;
    case 'fenced':
    case 'simulated_forbidden':
      return 403;
    case 'project_required':
    case 'text_required':
      return 422;
    case 'assignment_invalid':
    case 'start_failed':
    case 'version_conflict':
    case 'idempotency_conflict':
    case 'conflict':
    case 'not_ready':
    case 'unauthorized_action':
    case 'budget_exhausted':
    case 'lock_held':
      return 409;
    default:
      return 400;
  }
}
