// Never pass credentials to this check.
import { readdirSync, readFileSync, statSync, accessSync, constants } from 'node:fs';
import { createHash } from 'node:crypto';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const files = ['apps/rd-server/package.json','pnpm-lock.yaml','deploy/entrypoint.sh'];
for (const root of ['apps/rd-server/src','packages/contracts/src']) {
  for (const name of readdirSync(root,{recursive:true})) {
    const path=root+'/'+name;
    if (statSync(path).isFile()) files.push(path);
  }
}
const digest=hash(files.sort().map(path=>{
  const source=path==='deploy/entrypoint.sh' ? '/usr/local/bin/starmate-entrypoint' : path;
  return path+' '+hash(readFileSync(source))+'\n';
}).join(''));
if (digest!==process.argv[1] || process.env.STARMATE_P1_WRITABLE_IMAGE!=='1') throw Error('release mismatch');
if (process.argv[3]) {
  const runner=readFileSync('apps/rd-server/src/p1/migrations.ts','utf8');
  const schema=runner.match(/^export const P1_SCHEMA_VERSION = (\d+);/m)?.[1]
    ?? (runner.includes('if (applied < 10 || applied > 18)') ? '18' : undefined);
  if (schema!==process.argv[3]) throw Error('schema mismatch');
}
accessSync('apps/web/dist/index.html',constants.R_OK);
accessSync('/opt/ezone/ezone-mcp',constants.X_OK);
process.stdout.write('verified '+process.argv[2]+'\n');
