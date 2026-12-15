import type { ProjectCommand } from '@starmeta-ai/contracts/rd';
import { sanitizeEvidenceText, unavailableEvidenceText } from '../evidence-text';
import type { CommandRunnerAvailability, CommandRunnerInput, TestRecord } from './types';

/**
 * Fail-closed result for a runner that cannot execute safely: nothing is started,
 * no other runner is consulted, and the reason is structured for the UI/evidence
 * (W5 admission criterion A5).
 */
export function runnerUnavailableRecord(
  command: ProjectCommand,
  input: CommandRunnerInput,
  availability: CommandRunnerAvailability,
): TestRecord {
  const detail = availability.reason?.trim();
  return {
    commandId: command.id,
    resultFormat: command.resultFormat,
    cmd: sanitizeEvidenceText(command.command, { maxBytes: 16384, paths: [input.cwd, input.home] }).text,
    exitCode: null,
    passed: 0,
    failed: 0,
    notRun: 1,
    unknown: 1,
    status: 'unknown',
    durationMs: 0,
    reason: detail ? `runner_unavailable:${detail}` : 'runner_unavailable',
    log: unavailableEvidenceText('runner_unavailable'),
  };
}

/**
 * An availability probe that throws is itself a reason to refuse execution:
 * unknown -> unavailable -> fail closed, never "assume it works".
 */
export async function probeAvailability(
  check: () => Promise<CommandRunnerAvailability>,
): Promise<CommandRunnerAvailability> {
  try {
    return await check();
  } catch (error) {
    return { available: false, reason: `availability_check_failed:${(error as Error).message.slice(0, 100)}` };
  }
}
