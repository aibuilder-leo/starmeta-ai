import { RdError } from '@starmeta-ai/contracts/rd';
import { operatorOptions, scopedOmissions } from '../src/kstaff-operator';
import { RateLimited } from '../src/limits';

try {
  const [start, end, extra] = process.argv.slice(2);
  if (!start || !end || extra) throw new Error();
  const { bindings, client } = operatorOptions(process.env);
  console.log(JSON.stringify(scopedOmissions(await client.missing(start, end), bindings, { startDate: start, endDate: end }), null, 2));
} catch (error) {
  console.error(error instanceof RdError || error instanceof RateLimited ? error.message
    : '查漏报失败，请核对起止日期、上报配置和服务状态。');
  process.exitCode = 1;
}
