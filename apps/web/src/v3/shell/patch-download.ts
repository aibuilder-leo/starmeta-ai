import type { DeliveryView } from '../types';
import { versionFacts } from './evidence';

type PatchDownload = { reason: string } | { filename: string; text: string };

/** Use the selected record's frozen Git output, never the rendered rows or the current task's proof. */
export function patchDownload(delivery: DeliveryView, taskNumber: string, position?: number): PatchDownload | undefined {
  if (delivery.kind !== 'coding') return;
  const facts = versionFacts(delivery);
  if (facts.mismatch) return { reason: '补丁与本版的提交或验证记录不一致。' };
  const changes = facts.changes;
  if (!changes?.totals) return { reason: '此版本没有可用的补丁记录。' };
  if (changes.totals.files === 0) return;
  const { patch, totals } = changes;
  if (changes.filesTruncated || patch.truncated) return { reason: '文件列表或差异已截断，无法导出完整补丁。' };
  if (patch.redacted) return { reason: '差异已脱敏，无法还原原始改动。' };
  if (totals.binaryFiles || changes.files.some(file => file.binary))
    return { reason: '改动含二进制文件，文本补丁无法还原全部内容。' };
  if (patch.status !== 'available' || !patch.text.trim()) return { reason: '此版本没有可用的补丁文本。' };

  const name = taskNumber.replace(/[^A-Za-z0-9_-]/g, '_');
  const suffix = position === undefined ? '' : '-r' + position;
  return { filename: `${name}-v${delivery.version}${suffix}.patch`, text: patch.text };
}

export function savePatch(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/x-patch;charset=utf-8' }));
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
  } finally {
    URL.revokeObjectURL(url);
  }
}
