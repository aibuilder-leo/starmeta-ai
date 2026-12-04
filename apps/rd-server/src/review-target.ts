import { ErrorCodes, matchesReviewRepository, RdError, registeredReviewRepository, type CreateSessionBody, type ReviewTarget } from '@starmeta-ai/contracts/rd';
import type { CodeHost } from './codehost';
import type { ProjectRow } from './store';

export type ReviewProjectSnapshot = ProjectRow & { reviewProjectRef?: string };

export function reviewSessionRequest(body: CreateSessionBody): CreateSessionBody {
  if (!body.reviewTarget) return body;
  // An explicitly pinned head must still be checked when the link also supplies the number.
  return { ...body, workKind: 'review', mergeRequestIid: body.target?.type === 'merge_request' ? undefined : body.reviewTarget.iid };
}

/** Bind both the initial lookup and subsequent review operations to the same registered path. */
export function bindReviewRepository(project: ProjectRow, target?: ReviewTarget, adapter?: CodeHost['mode']): ReviewProjectSnapshot {
  if (!target) return project;
  const { codeHostKind, remoteProjectRef = project.gitlab_id } = JSON.parse(project.settings_json) as {
    codeHostKind?: CodeHost['mode']; remoteProjectRef?: string | null;
  };
  if (codeHostKind !== 'github' && codeHostKind !== 'gitlab') {
    throw new RdError(ErrorCodes.review_target_unverifiable, '无法核对所选项目的代码托管类型');
  }
  if (target.provider !== codeHostKind || (adapter && adapter !== 'fake' && adapter !== codeHostKind)) {
    throw new RdError(ErrorCodes.review_target_repository_mismatch, '评审目标与所选项目的代码托管类型不一致');
  }
  const registered = registeredReviewRepository({ remoteProjectRef, displayHttpUrl: project.display_http_url }, codeHostKind);
  if (!registered) throw new RdError(ErrorCodes.review_target_unverifiable, '无法核对所选项目的远端仓库');
  if (!matchesReviewRepository(target, registered.repository)) {
    throw new RdError(ErrorCodes.review_target_repository_mismatch, '评审目标与所选项目的远端仓库不一致');
  }
  return { ...project, reviewProjectRef: registered.repository };
}

/** Old tasks retain their original routing. A linked review uses the path verified at dispatch for every read and comment. */
export function codeHostProjectRef(project: ReviewProjectSnapshot): string {
  return project.reviewProjectRef ?? (project.gitlab_id || project.id);
}
