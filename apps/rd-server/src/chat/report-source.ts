import { AnalysisReport, ErrorCodes, RdError, reportAdviceExcerpt, ReportSource, type ReportReference } from '@starmeta-ai/contracts/rd';
import type { Store } from '../store';

export function acceptedReport(store:Store, projectId:string, ref:ReportReference) {
  const task=store.mustTask(ref.taskId);
  const latest=store.artifacts(task.id).find(item=>item.kind==='report' && item.delivery_version===task.delivery_version);
  const review=store.reviews(task.id).find(item=>item.delivery_version===task.delivery_version);
  if (task.project_id!==projectId || task.deleted_at || task.archived_at || task.work_kind!=='analysis' || task.state!=='done' ||
      ref.deliveryVersion!==task.delivery_version || latest?.sha256!==ref.reportHash ||
      review?.decision!=='accept' || (review.evidence_id && review.evidence_id!==latest.evidence_id))
    throw new RdError(ErrorCodes.version_conflict,'来源报告已变化或未验收，请在原项目重新打开最新报告。');
  const source=ReportSource.parse({...ref,publicNumber:task.public_number,baseSha:latest.base_sha});
  const referenceOnly=source.action==='repair' && source.attachAdvice
    ? reportAdviceExcerpt(AnalysisReport.parse(JSON.parse(latest.data_json))) : undefined;
  return {source,referenceOnly};
}
