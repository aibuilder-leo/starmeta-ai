import { z } from 'zod';

// Only gateway model names are configurable. Addresses and authentication stay on the server.
export const MAX_EMPLOYEE_OUTPUT_TOKENS = 131072;

export const EmployeeModelId = z.string().min(1).max(120)
  .regex(/^[a-zA-Z0-9][\w.:-]*(?:\/[a-zA-Z0-9][\w.:-]*)?$/)
  .refine(value => !/^(?:sk-|github_pat_|gh[pousr]_|glpat-|xox[baprs]-)/i.test(value));
export const EmployeeModelChoice = z.strictObject({
  model: EmployeeModelId.nullable(),
  reasoning: z.enum(['default', 'low', 'medium', 'high', 'max']),
  maxTokens: z.number().int().min(512).max(MAX_EMPLOYEE_OUTPUT_TOKENS).nullable(),
});
export type EmployeeModelChoice = z.infer<typeof EmployeeModelChoice>;
export const EmployeeModelUpdate = z.strictObject({
  expectedVersion: z.number().int().positive(),
  // Only the platform can enable the additional max tier for a verified route.
  choice: EmployeeModelChoice.refine(value => value.reasoning !== 'max'),
});
export const EmployeeModelView = z.strictObject({
  version: z.number().int().positive(), editable: z.boolean(),
  platformManaged: z.literal(true).optional(),
  defaultModel: EmployeeModelId, models: z.array(EmployeeModelId).min(1).max(32),
  reasoningModels: z.array(EmployeeModelId).max(32), ceiling: z.number().int().positive(),
  choice: EmployeeModelChoice,
});
/** A missing real runtime is a normal read-only state, with no selectable routes. */
export const EmployeeModelStatus = EmployeeModelView.nullable();
export type EmployeeModelView = z.infer<typeof EmployeeModelView>;
