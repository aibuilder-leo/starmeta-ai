import { z } from 'zod';

export const RunnerKind = z.enum(['local', 'cloud']);
export type RunnerKind = z.infer<typeof RunnerKind>;
export const RunnerPreference = z.enum(['auto', 'local', 'cloud']);
export type RunnerPreference = z.infer<typeof RunnerPreference>;
