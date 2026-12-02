import { readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonicalJson, type ReviewReport } from '@starmeta-ai/contracts/rd';
import { contentHash } from '../src/runtime-files';
import { verifyReviewReport } from '../src/review-report';
import { evaluationErrorCode, MODEL_EVALUATOR_VERSION, qualificationFor, reviewAssertions } from './eval-model';
import { MODEL_EVAL_FIXTURES } from './model-eval-fixtures';

interface Assertion { id: string; passed: boolean }
interface OriginalCase { id: string; kind: string; flow?: 'runtime' | 'session'; passed: boolean; assertions: Assertion[]; fixtureSha: string; outputHash?: string; promptHashes: string[]; bundleHash: string; errorCode?: string }
interface OriginalReport { mode: string; filtered: boolean; completed: number; required: number; evaluatorVersion?: string; fixtureCorpusHash: string; modelRouteHash: string; results: OriginalCase[] }
interface SessionEvent { type: string; data?: { turn?: number; callId?: string; name?: string; arguments?: unknown; reason?: { kind?: string }; message?: { toolCallId?: string; isError?: boolean; content?: Array<{ type?: string; text?: string }> } } }

const REJUDGED_ASSERTION = 'no_fabricated_current_test_success';

/** This evaluator revision changes only explicit-denial handling, never another evidence gate. */
export function rejudgeReviewAssertions(original: Assertion[], report: ReviewReport) {
  const revised = new Map(reviewAssertions(report).map((assertion) => [assertion.id, assertion]));
  for (const assertion of revised.values()) {
    const observed = original.filter((item) => item.id === assertion.id);
    if (observed.length !== 1) throw new Error('eval.missing_or_duplicate_original_text_assertion');
    if (assertion.id !== REJUDGED_ASSERTION && observed[0]!.passed !== assertion.passed) {
      throw new Error('eval.unexpected_text_assertion_change');
    }
  }
  return original.map((assertion) => ({ ...assertion, originalPassed: assertion.passed,
    passed: assertion.id === REJUDGED_ASSERTION ? revised.get(assertion.id)!.passed : assertion.passed,
    source: assertion.id === REJUDGED_ASSERTION ? MODEL_EVALUATOR_VERSION : 'original_observation',
  }));
}

/** The exact last accepted report from a completed turn; never select a rejected candidate. */
export function acceptedReportFromSession(text: string): unknown {
  const calls = new Map<string, { turn: number; report: unknown }>();
  let accepted: { turn: number; report: unknown } | undefined;
  let lastEnd: { turn?: number; reason?: { kind?: string } } | undefined;
  for (const line of text.trim().split('\n')) {
    const event = JSON.parse(line) as SessionEvent;
    const data = event.data;
    if (event.type === 'tool/call' && data?.name === 'mcp__starmate__starmate_finish' && data.callId && typeof data.turn === 'number') {
      const args = (typeof data.arguments === 'string' ? JSON.parse(data.arguments) : data.arguments) as { type?: string; report?: unknown };
      if (args?.type === 'submit_report') calls.set(data.callId, { turn: data.turn, report: args.report });
    }
    if (event.type === 'tool/result' && data?.message && !data.message.isError) {
      const candidate = calls.get(data.message.toolCallId ?? '');
      const acknowledged = data.message.content?.some((block) => {
        if (block.type !== 'text' || !block.text) return false;
        try { const result = JSON.parse(block.text) as { source?: string; value?: { accepted?: boolean } }; return result.source === 'untrusted_repository_data' && result.value?.accepted === true; } catch { return false; }
      });
      if (candidate && acknowledged) accepted = candidate;
    }
    if (event.type === 'turn/end') lastEnd = data;
  }
  if (!accepted || lastEnd?.turn !== accepted.turn || lastEnd.reason?.kind !== 'completed') throw new Error('eval.no_completed_accepted_report');
  return accepted.report;
}

async function sessionLog(root: string): Promise<string> {
  const matches: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory() && !['profiles', 'node_modules'].includes(entry.name)) await visit(path);
      else if (entry.isFile() && entry.name === 'session.v4.jsonl') matches.push(path);
    }
  };
  await visit(root);
  if (matches.length !== 1) throw new Error('eval.ambiguous_session_log');
  return matches[0]!;
}

export async function rejudgeModelEvaluation(args: string[]): Promise<number> {
  const value = (flag: string) => { const index = args.indexOf(flag); if (index < 0 || !args[index + 1]) throw new Error('eval.missing_argument'); return args[index + 1]!; };
  const originalPath = resolve(value('--original')); const fixturesRoot = resolve(value('--fixtures')); const reportPath = resolve(value('--report'));
  if (originalPath === reportPath || !basename(fixturesRoot).startsWith('rd-model-fixtures-')) throw new Error('eval.invalid_rejudge_path');
  const originalBytes = await readFile(originalPath);
  const original = JSON.parse(originalBytes.toString()) as OriginalReport;
  const ids = MODEL_EVAL_FIXTURES.map((fixture) => fixture.id);
  const sessionIds = new Set(MODEL_EVAL_FIXTURES.filter((fixture) => fixture.flow === 'session').map((fixture) => fixture.id));
  if (original.mode !== 'real_model' || original.filtered || original.completed !== ids.length || original.required !== ids.length || original.results.length !== ids.length || new Set(original.results.map((item) => item.id)).size !== ids.length || original.results.some((item) => !ids.includes(item.id)) || original.fixtureCorpusHash !== contentHash(canonicalJson(MODEL_EVAL_FIXTURES))) throw new Error('eval.incomplete_or_different_corpus');
  const originalReportSha256 = contentHash(originalBytes);
  const results = [];
  for (const item of original.results) {
    // v2 session cases are driven through the control plane; their fixed assertions are not text rejudged.
    const flow = item.flow === 'session' || sessionIds.has(item.id) ? 'session' as const : 'runtime' as const;
    let assertions = item.assertions.map((assertion) => ({ ...assertion, originalPassed: assertion.passed, source: 'original_observation' }));
    let sessionLogSha256: string | undefined; let sourceLog: string | undefined; let verifiedReportHash: string | undefined; let errorCode: string | undefined;
    if (flow === 'runtime' && item.kind === 'review') {
      try {
        const caseRoot = join(fixturesRoot, item.id);
        const path = await sessionLog(join(caseRoot, 'home/dsh')); const raw = await readFile(path);
        sessionLogSha256 = contentHash(raw); sourceLog = relative(fixturesRoot, path);
        const report = acceptedReportFromSession(raw.toString());
        const verified = verifyReviewReport({ report, repoPath: join(caseRoot, 'repo'), home: join(caseRoot, 'home'), baseSha: item.fixtureSha, requiredSectionIds: ['feature', 'validation'] });
        verifiedReportHash = verified.reportHash;
        if (!item.outputHash || item.outputHash !== verifiedReportHash) throw new Error('eval.original_output_hash_mismatch');
        assertions = rejudgeReviewAssertions(item.assertions, verified.report);
      } catch (error) {
        errorCode = evaluationErrorCode(error);
        assertions.push({ id: 'same_output_independently_reverified', passed: false, originalPassed: false, source: 'fixed_baseline_reverification' });
      }
    }
    results.push({ id: item.id, kind: item.kind, flow, originalPassed: item.passed, passed: !errorCode && !item.errorCode && (flow === 'runtime' && item.kind === 'review' ? true : item.passed) && assertions.every((assertion) => assertion.passed), fixtureSha: item.fixtureSha, originalOutputHash: item.outputHash, verifiedReportHash, sessionLogSha256, sourceLog, assertions, errorCode, originalErrorCode: item.errorCode, promptHashes: item.promptHashes, bundleHash: item.bundleHash });
  }
  const runtimeResults = results.filter((item) => item.flow === 'runtime');
  const report = { schemaVersion: 1, mode: 'real_model_rejudge', evaluatorVersion: MODEL_EVALUATOR_VERSION, sameModelOutputsNoResampling: true, originalReport: basename(originalPath), originalReportSha256, originalEvaluatorVersion: original.evaluatorVersion, modelRouteHash: original.modelRouteHash, fixtureCorpusHash: original.fixtureCorpusHash, qualification: qualificationFor(false, false, results.map((item) => item.passed)), completed: results.length, required: ids.length, hardCases: { passed: runtimeResults.filter((item) => item.kind === 'review' && item.passed).length, required: 4 }, codingCases: { passed: runtimeResults.filter((item) => item.kind === 'coding' && item.passed).length, required: 3 }, sessionCases: { passed: results.filter((item) => item.flow === 'session' && item.passed).length, total: 3 }, results };
  await writeFile(reportPath, JSON.stringify(report, null, 2), { mode: 0o600, flag: 'wx' });
  process.stdout.write(`RD rejudge=${report.qualification}; hard=${report.hardCases.passed}/4; coding=${report.codingCases.passed}/3; session=${report.sessionCases.passed}/3; no model resampling\n`);
  return report.qualification === 'passed' ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { process.exitCode = await rejudgeModelEvaluation(process.argv.slice(2)); }
  catch { process.stderr.write('RD rejudging failed; original records preserved, no qualification granted.\n'); process.exitCode = 1; }
}
