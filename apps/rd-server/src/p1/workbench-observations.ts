import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import {
  ErrorCodes, ObservationScreenshotMetadata, RdError, type CallerContext, type ObservationScreenshotRequest,
} from '@starmeta-ai/contracts/rd';
import { AuthError } from '../auth/service';
import type { Db } from '../db';
import { sanitizeEvidenceText } from '../evidence-text';
import { OBSERVATION_TEXT_MAX_BYTES } from '../observations';
import { contentHash } from '../runtime-files';
import type { ObservationEvidencePort, ObservationScreenshotResult, ProjectAccess } from './ports';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
export const WORKBENCH_SCREENSHOT_MAX_BYTES = 8 * 1024 * 1024;
type Unavailable = Extract<ObservationScreenshotMetadata, { status: 'unavailable' }>;
type UnavailableReason = Unavailable['reason'];

interface Options {
  dataDir: string;
  evidence?: ObservationEvidencePort;
  screenshotPrivacy?: (request: ObservationScreenshotRequest) => UnavailableReason | undefined;
}

interface TaskIdentity {
  id: string;
  projectId: string;
}

interface ObservationRecord {
  id: string;
  taskId: string;
  systemId: string;
  systemName: string;
  registeredUrl: string;
  observationUrl: string;
  capturedAt: string;
  screenshotArtifactId: string | null;
  textDigest: string;
  textBytes: number;
  textPath: string;
  readOnlyConfirmed: number;
}

const OBSERVATIONS = `
  SELECT o.id, o.task_id AS taskId, o.system_id AS systemId, s.name AS systemName, s.url AS registeredUrl,
    o.url AS observationUrl, o.captured_at AS capturedAt, o.screenshot_artifact_id AS screenshotArtifactId,
    o.text_digest AS textDigest, o.text_bytes AS textBytes, o.text_path AS textPath,
    s.read_only_confirmed AS readOnlyConfirmed
  FROM observations o JOIN project_systems s ON s.id = o.system_id
  WHERE o.task_id = ? AND s.project_id = ?`;

function unavailable(reason: UnavailableReason): Unavailable {
  return { status: 'unavailable', reason };
}

function notFound(): never {
  throw new RdError(ErrorCodes.not_found, '观察证据不存在或不可见');
}

function displayUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch { return null; }
}

export class P1WorkbenchObservations {
  constructor(private readonly db: Db, private readonly access: ProjectAccess, private readonly options: Options) {}

  list(caller: CallerContext, taskRef: string) {
    const task = this.task(taskRef);
    this.access.require(caller, 'read', { kind: 'task', projectId: task.projectId, taskId: task.id });
    const observations = this.db.all<ObservationRecord>(OBSERVATIONS + ' ORDER BY o.captured_at, o.rowid', task.id, task.projectId);
    return {
      observations: observations.map((row) => {
        const text = this.text(row);
        const restriction = this.restriction(task, row);
        return {
          id: row.id, systemId: row.systemId, systemName: row.systemName, url: displayUrl(row.registeredUrl),
          observationUrl: displayUrl(row.observationUrl), capturedAt: row.capturedAt, text: text ?? '',
          textDigest: row.textDigest, textBytes: row.textBytes, successful: row.textBytes > 0,
          textAvailable: text !== null, screenshot: restriction ?? { status: 'retained' as const },
        };
      }),
    };
  }

  async readScreenshot(caller: CallerContext, taskRef: string, observationId: string, sessionActive?: () => boolean): Promise<ObservationScreenshotResult> {
    const requireSession = () => { if (sessionActive && !sessionActive()) throw new AuthError('auth_required'); };
    requireSession();
    const task = this.task(taskRef);
    const row = this.authorizeObservation(caller, task, observationId);
    const restriction = this.restriction(task, row);
    if (restriction) return restriction;

    const request = { taskId: task.id, projectId: task.projectId, observationId };
    let result: ObservationScreenshotResult;
    requireSession();
    try { result = await this.options.evidence!.readScreenshot(request); }
    catch { result = unavailable('missing_artifact'); }
    if (!result || typeof result !== 'object' || !('status' in result)) result = unavailable('missing_artifact');
    const source = result.status === 'available' && result.stream instanceof Readable ? result.stream : null;
    source?.once('error', () => undefined);

    const checkCurrent = (): Unavailable | null => {
      requireSession();
      const currentTask = this.task(taskRef);
      if (currentTask.id !== task.id || currentTask.projectId !== task.projectId) notFound();
      const current = this.authorizeObservation(caller, currentTask, observationId);
      const currentRestriction = this.restriction(currentTask, current);
      if (currentRestriction) return currentRestriction;
      if (current.systemId !== row.systemId || current.screenshotArtifactId !== row.screenshotArtifactId) return unavailable('missing_artifact');
      return null;
    };

    let stream: Readable | null = null;
    try {
      const currentRestriction = checkCurrent();
      if (currentRestriction) {
        source?.destroy();
        return currentRestriction;
      }
      if (result.status === 'unavailable') {
        const metadata = ObservationScreenshotMetadata.safeParse(result);
        return metadata.success && metadata.data.status === 'unavailable' ? metadata.data : unavailable('missing_artifact');
      }

      const metadata = ObservationScreenshotMetadata.safeParse({ status: result.status, contentType: result.contentType, byteLength: result.byteLength });
      if (!source || !metadata.success || metadata.data.status !== 'available' || metadata.data.byteLength > WORKBENCH_SCREENSHOT_MAX_BYTES) {
        source?.destroy();
        return unavailable('missing_artifact');
      }

      const { byteLength } = metadata.data;
      const requireCurrent = () => { if (checkCurrent()) notFound(); };
      stream = await this.pngStream(source, byteLength, requireCurrent);
      if (!stream) return checkCurrent() ?? unavailable('missing_artifact');
      const latestRestriction = checkCurrent();
      if (latestRestriction) {
        stream.destroy();
        return latestRestriction;
      }
      return { ...metadata.data, stream };
    } catch (error) {
      stream?.destroy();
      source?.destroy();
      throw error;
    }
  }

  private task(ref: string): TaskIdentity {
    const task = this.db.get<TaskIdentity>('SELECT id, project_id AS projectId FROM tasks WHERE id = ? OR public_number = ? ORDER BY id = ? DESC LIMIT 1',
      ref, ref, ref);
    return task ?? notFound();
  }

  private authorizeObservation(caller: CallerContext, task: TaskIdentity, observationId: string): ObservationRecord {
    const row = this.db.get<ObservationRecord>(OBSERVATIONS + ' AND o.id = ?', task.id, task.projectId, observationId);
    if (!row) notFound();
    this.access.require(caller, 'read', { kind: 'observation', projectId: task.projectId, taskId: task.id, resourceId: row.id });
    return row;
  }

  private restriction(task: TaskIdentity, row: ObservationRecord): Unavailable | null {
    const reason = this.options.screenshotPrivacy?.({ projectId: task.projectId, taskId: task.id, observationId: row.id });
    if (reason) return unavailable(reason);
    if (row.readOnlyConfirmed !== 1 || !row.screenshotArtifactId) return unavailable('not_captured');
    return this.options.evidence ? null : unavailable('missing_artifact');
  }

  private text(row: ObservationRecord): string | null {
    if (!row.textPath || row.textBytes <= 0 || row.textBytes > OBSERVATION_TEXT_MAX_BYTES ||
      !/^[A-Za-z0-9_-]+$/.test(row.taskId) || !/^[A-Za-z0-9_-]+$/.test(row.id)) return null;
    let fd: number | undefined;
    try {
      const parts = ['artifacts', 'observations', row.taskId, row.id + '.txt'];
      const filename = resolve(this.options.dataDir, ...parts);
      if (resolve(row.textPath) !== filename || !lstatSync(filename).isFile() ||
        realpathSync(filename) !== resolve(realpathSync(this.options.dataDir), ...parts)) return null;
      fd = openSync(filename, 'r');
      const current = fstatSync(fd);
      if (!current.isFile() || current.size !== row.textBytes) return null;
      const buffer = Buffer.alloc(row.textBytes + 1);
      if (readSync(fd, buffer, 0, buffer.length, 0) !== row.textBytes) return null;
      const text = buffer.subarray(0, row.textBytes).toString('utf8');
      if (contentHash(text) !== row.textDigest) return null;
      return sanitizeEvidenceText(text, { maxBytes: OBSERVATION_TEXT_MAX_BYTES, paths: [this.options.dataDir] }).text;
    } catch {
      return null;
    } finally { if (fd !== undefined) closeSync(fd); }
  }

  private async pngStream(source: Readable, expected: number, requireCurrent: () => void): Promise<Readable | null> {
    const iterator = source[Symbol.asyncIterator]();
    let read = 0;
    const chunk = (value: unknown): Buffer => {
      if (!(value instanceof Uint8Array) || value.byteLength === 0) notFound();
      const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      read += bytes.length;
      if (read > expected) notFound();
      return bytes;
    };

    let prefix = Buffer.alloc(0);
    try {
      while (prefix.length < PNG_SIGNATURE.length) {
        const next = await iterator.next();
        requireCurrent();
        if (next.done) notFound();
        prefix = Buffer.concat([prefix, chunk(next.value)]);
      }
      if (!prefix.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) notFound();
    } catch (error) {
      source.destroy();
      if (error instanceof AuthError) throw error;
      return null;
    }

    const output = Readable.from((async function* () {
      try {
        requireCurrent();
        yield prefix;
        while (true) {
          const next = await iterator.next();
          requireCurrent();
          if (next.done) break;
          yield chunk(next.value);
        }
        if (read !== expected) notFound();
      } catch (error) {
        if (error instanceof AuthError) throw error;
        notFound();
      } finally { source.destroy(); }
    })(), { objectMode: false, highWaterMark: 1 });
    output.once('close', () => source.destroy());
    return output;
  }
}
