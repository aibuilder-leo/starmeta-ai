import { z } from 'zod';
import {
  EmployeeModelChoice, EmployeeModelId, MAX_EMPLOYEE_OUTPUT_TOKENS, type EmployeeModelUpdate, EmployeeModelView, ErrorCodes, RdError, requestHash,
} from '@starmeta-ai/contracts/rd';
import type { DshModelConfig } from './dsh-coding';
import type { Store } from './store';

const modelList = z.array(EmployeeModelId).max(32);
const inherit: EmployeeModelChoice = { model: null, reasoning: 'default', maxTokens: null };
const unavailable = () => new RdError(ErrorCodes.not_ready, '员工模型不可用，请检查平台提供的模型或调整配置');
const setting = (id: string) => 'employee.model.v1.' + id;
const snapshot = (taskId: string, id: string) => 'task.model.v1.' + requestHash([taskId, id]);

export function employeeModelCatalog(env: NodeJS.ProcessEnv) {
  function names(raw?: string) {
    if (!raw?.trim()) return [];
    try { return modelList.parse(JSON.parse(raw)); }
    catch { throw new Error('员工模型列表应为合法模型名称的 JSON 数组'); }
  }
  const models = names(env.STARMATE_EMPLOYEE_MODELS);
  const reasoningModels = names(env.STARMATE_REASONING_MODELS);
  if (new Set([env.STARMATE_MODEL_NAME?.trim(), ...models]).size > 32 ||
    reasoningModels.some(id => !models.includes(id) && id !== env.STARMATE_MODEL_NAME?.trim()))
    throw new Error('请核对员工模型数量和支持推理强度的模型列表');
  return { models, reasoningModels };
}

export function platformModel(env: NodeJS.ProcessEnv, model: string, reasoningModels: string[]) {
  const value = env.STARMATE_MODEL_FIXED_EFFORT?.trim();
  if (!value) return {};
  const effort = EmployeeModelChoice.shape.reasoning.exclude(['default']).safeParse(value);
  if (!effort.success || !reasoningModels.includes(model))
    throw new Error('请核对 STARMATE_MODEL_FIXED_EFFORT 和默认模型的推理能力');
  return { platformManaged: true, reasoningEffort: effort.data };
}

/** A previous default may be pinned to a different gateway. Never retry on another identity. */
export function previousModelRoute(env: NodeJS.ProcessEnv, models: string[]) {
  const model = env.STARMATE_PREVIOUS_MODEL_NAME?.trim();
  const endpoint = env.STARMATE_PREVIOUS_MODEL_BASE_URL?.trim();
  const apiKey = env.STARMATE_PREVIOUS_MODEL_API_KEY?.trim();
  if (!model && !endpoint && !apiKey) return;
  const url = endpoint && URL.parse(endpoint);
  if (!model || model === env.STARMATE_MODEL_NAME?.trim() || !models.includes(model) || !apiKey ||
      !url || url.protocol !== 'https:' || url.username || url.password || url.href.includes('?') || url.href.includes('#')) {
    throw new Error('请核对原默认模型、可选模型列表、HTTPS 网关和专用凭据');
  }
  return { model, baseUrl: url.href.replace(/\/$/, ''), apiKey };
}

export function modelLimits(config: DshModelConfig) {
  return {
    ...(config.maxTokens ? { max_tokens: config.maxTokens } : {}),
    ...(config.reasoningEffort ? { reasoning_effort: config.reasoningEffort } : {}),
  };
}

/** Server-held routes. Only names and bounds are stored, never endpoint, credentials or prompts. */
export class EmployeeModels {
  private readonly models: string[];
  private readonly reasoningModels: string[];
  private readonly ceiling: number;
  constructor(private readonly store: Store, private readonly base: DshModelConfig) {
    this.models = [...new Set([base.model, ...(base.catalog?.models ?? [])])];
    this.reasoningModels = base.catalog?.reasoningModels ?? [];
    this.ceiling = Math.min(base.maxTokens ?? MAX_EMPLOYEE_OUTPUT_TOKENS, MAX_EMPLOYEE_OUTPUT_TOKENS);
  }

  private current(id: string): EmployeeModelChoice {
    const choice = EmployeeModelChoice.parse(this.store.getSetting(setting(id)) ?? inherit);
    if (!this.base.platformManaged) return choice;
    return { ...choice, model: this.base.model, reasoning: this.base.reasoningEffort! };
  }

  view(id: string, editable: boolean) {
    if (!EmployeeModelId.safeParse(this.base.model).success) throw unavailable();
    return EmployeeModelView.parse({ version: this.store.mustEmployee(id).version, editable: editable && !this.base.platformManaged,
      ...(this.base.platformManaged ? { platformManaged: true } : {}),
      defaultModel: this.base.model, models: this.models, reasoningModels: this.reasoningModels,
      ceiling: this.ceiling, choice: this.current(id) });
  }

  resolve(choice: EmployeeModelChoice): DshModelConfig {
    const model = choice.model ?? this.base.model;
    if (!this.models.includes(model) || (choice.maxTokens && choice.maxTokens > this.ceiling)
      || (choice.reasoning !== 'default' && !this.reasoningModels.includes(model))) throw unavailable();
    const { previous, ...defaults } = this.base;
    const route = { ...defaults, model };
    // A task snapshot (including "default") stays authoritative across platform changes.
    if (this.base.platformManaged || model !== this.base.model) delete route.reasoningEffort;
    if (previous?.model === model) {
      route.baseUrl = previous.baseUrl;
      route.apiKey = previous.apiKey;
    }
    if (model !== this.base.model) {
      delete route.priceMilliPer1kInput;
      delete route.priceMilliPer1kOutput;
    }
    if (choice.maxTokens) route.maxTokens = choice.maxTokens;
    if (choice.reasoning !== 'default') route.reasoningEffort = choice.reasoning;
    return route;
  }

  /** A delegated child inherits the choice pinned when its group accepted the work. */
  freeze(taskId: string, id: string, sourceTaskId?: string) {
    const key = snapshot(taskId, id);
    if (this.store.getSetting(key) !== null) throw new RdError(ErrorCodes.conflict, '任务模型已固定');
    const choice = sourceTaskId ? EmployeeModelChoice.parse(this.store.getSetting(snapshot(sourceTaskId, id))) : this.current(id);
    if (sourceTaskId && !choice.model) throw unavailable();
    const config = this.resolve(choice);
    this.store.setSetting(key, { ...choice, model: config.model });
  }

  route(id: string, taskId?: string) {
    if (!taskId) return this.resolve(this.current(id));
    const value = this.store.getSetting(snapshot(taskId, id));
    // A legacy task predating employee options must never read a later employee preference.
    if (value === null) return this.resolve({ ...inherit, model: this.base.previous?.model ?? null });
    const parsed = EmployeeModelChoice.safeParse(value);
    if (!parsed.success || !parsed.data.model) throw unavailable();
    return this.resolve(parsed.data);
  }

  check(id: string, body: z.infer<typeof EmployeeModelUpdate>) {
    if (this.base.platformManaged) throw new RdError(ErrorCodes.conflict, '模型与推理强度由平台统一设置');
    if (this.store.getSetting('kill_switch') === true) throw unavailable();
    if (this.store.mustEmployee(id).version !== body.expectedVersion)
      throw new RdError(ErrorCodes.version_conflict, '员工配置已变更，请刷新后重试');
    return this.resolve(body.choice);
  }

  save(id: string, body: z.infer<typeof EmployeeModelUpdate>, key: string) {
    if (this.base.platformManaged) throw new RdError(ErrorCodes.conflict, '模型与推理强度由平台统一设置');
    return this.store.atomic(() => {
      const hash = requestHash({ id, ...body });
      const old = this.store.getIdem(key);
      if (old) {
        if (old.request_hash !== hash || !old.response_json) throw new RdError(ErrorCodes.idempotency_conflict, '请刷新后重试');
        return EmployeeModelView.parse(JSON.parse(old.response_json));
      }
      this.check(id, body);
      this.store.insertIdem(key, hash);
      this.store.setSetting(setting(id), body.choice);
      const row = this.store.mustEmployee(id);
      this.store.patchEmployee(id, body.expectedVersion, { active_revision_id: row.active_revision_id });
      this.store.audit('employee.model', '更新员工模型，已有任务保留原配置', { employeeId: id });
      const view = this.view(id, true);
      this.store.completeIdem(key, 200, view);
      return view;
    });
  }
}
