import { expect, it } from 'vitest';
import { EmployeeModelChoice, EmployeeModelUpdate, EmployeeModelView } from '../src/rd';

it('represents managed reasoning in task snapshots and views without expanding client overrides', () => {
  const choice = { model: 'primary', reasoning: 'max', maxTokens: null };
  const view = { version: 1, editable: false, platformManaged: true, defaultModel: 'primary',
    models: ['primary'], reasoningModels: ['primary'], ceiling: 8192, choice };
  expect(EmployeeModelView.parse(view).choice).toEqual(EmployeeModelChoice.parse(choice));
  expect(EmployeeModelUpdate.safeParse({ expectedVersion: 1, choice }).success).toBe(false);
  expect(EmployeeModelChoice.safeParse({ ...choice, reasoning: 'unsupported' }).success).toBe(false);
  expect(EmployeeModelView.safeParse({ ...view, apiKey: 'hidden' }).success).toBe(false);
});
