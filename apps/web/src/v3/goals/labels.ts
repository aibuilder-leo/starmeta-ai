import type { GoalState } from '@starmeta-ai/contracts/rd/browser';

export const states:Record<GoalState,string>={draft:'待确认',active:'推进中',risk:'临近截止',blocked:'需处理',ready:'待验收',
  achieved:'已达成',rechecking:'核对中',paused:'已暂停',expired:'已到期',stopped:'已结束',revoked:'授权变化'};
