import type { ProjectCommand } from '@starmeta-ai/contracts/rd';
import { selectRunner } from './command-runners';
import type { CommandRunnerInput, TestRecord } from './command-runners/types';

export type { TestRecord } from './command-runners/types';

/**
 * Compatibility entry retained for existing callers (`verify.ts`, `runtime-proxy.ts`)
 * and tests: one project command through the selected runner.
 *
 * X5 moved the implementation verbatim into `command-runners/seatbelt-single.ts`;
 * the only semantic change is the W5 A5 fail-closed path: a runner that is not
 * available returns a structured `unknown` record instead of being attempted.
 */
export async function executeProjectCommand(command: ProjectCommand, input: CommandRunnerInput): Promise<TestRecord> {
  return selectRunner().run(command, input);
}
