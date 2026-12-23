import { useState } from 'react';
import { GrowthCloudCheck, type GrowthCloudSync } from '@starmeta-ai/contracts/rd/browser';
import { post } from '../http';
import { Button, useAction } from '../ui';

const labels = {
  pending: '云端同步待确认',
  submitted: '已提交云端提取，尚未回读',
  recalled: '已从云端回读本版',
  removal_requested: '已请求云端移除，结果待确认',
  unverified: '云端同步结果未确认',
};

export function CloudSync({ sync, projectId, memoryId, version, revision, disabled }: {
  sync: GrowthCloudSync; projectId: string; memoryId: string; version: number; revision: number; disabled?: boolean;
}) {
  const { run, busy, error } = useAction();
  const [result, setResult] = useState<'recalled' | 'not_found' | 'unavailable'>();
  const recalled = result === 'recalled' || sync.status === 'recalled';
  const label = recalled ? labels.recalled : result === 'not_found' ? '暂未查到本版，可稍后重试'
    : result === 'unavailable' ? '云端暂不可用，未能核验本版' : labels[sync.status];
  function verify() {
    void run(async () => {
      const receipt = GrowthCloudCheck.parse(await post('/api/memories/' + encodeURIComponent(memoryId) + '/growth/verify',
        { projectId, expectedVersion: version }));
      if (receipt.id !== memoryId || receipt.version !== version || receipt.revision !== revision) throw Error();
      setResult(receipt.result);
    });
  }
  return <div>
    <span role="status">{busy ? '正在核验云端记录…' : error ? '核验未完成，请刷新后重试' : label}</span>
    {sync.canVerify && !recalled && <Button kind="ghost" disabled={busy || disabled} onClick={verify}>核验回读</Button>}
  </div>;
}
