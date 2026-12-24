import { RdError } from '@starmeta-ai/contracts/rd';
import { checkKstaff } from '../src/kstaff-operator';

try {
  const bindings = checkKstaff(process.env);
  console.log(JSON.stringify({ message: '本地检查通过，未访问 KStaff。回执仅反映本地记录。', bindings }, null, 2));
} catch (error) {
  console.error(error instanceof RdError ? error.message : '无法检查控制面，请核对可写版配置、数据目录和数据库版本。');
  process.exitCode = 1;
}
