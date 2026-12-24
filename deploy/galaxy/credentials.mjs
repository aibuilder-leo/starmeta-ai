import { chmodSync, copyFileSync, statSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const dir='/run/starmate-intake/';
const setup=process.argv[1]==='profile';
for (const name of ['galaxy.json','ezone.env',...(setup ? ['projects.json'] : [])]) {
  const file=dir+name;
  copyFileSync('/run/credentials/'+name,file);
  chmodSync(file,0o600);
  if (statSync(file).uid!==process.getuid()) throw Error('invalid credential owner');
}
if (setup) {
  try {
    const {readProfiles,intakeForWorkbench}=await import('./apps/rd-server/src/intake/galaxy.ts');
    const profiles=readProfiles(dir+'projects.json');
    const key=JSON.parse(readFileSync(dir+'galaxy.json','utf8'));
    const ezone=parseEnv(readFileSync(dir+'ezone.env','utf8'));
    if (profiles.length!==1 || intakeForWorkbench(profiles,process.argv[2]).length!==1 ||
        !/^glx_[a-zA-Z0-9_-]{12,256}$/.test(key.token) || !ezone.EZONE_ACCESS_TOKEN) throw Error();
    const p=profiles[0];
    if (p.owner.kind!=='user' || p.workbenchOrigin!==process.argv[2] || key.origin!==p.galaxy.origin ||
        p.galaxy.watch?.api?.credentialFile!==dir+'galaxy.json' || !p.repairPaths ||
        p.ezone?.origin!==process.argv[3] || p.ezone.origin!==ezone.EZONE_BASE_URL ||
        p.ezone.repository!==ezone.EZONE_REPOSITORY || p.ezone.company!==ezone.EZONE_COMPANY_NAME ||
        p.ezone.credentialFile!==dir+'ezone.env' || p.ezone.executable!=='/opt/ezone/ezone-mcp' ||
        !p.ezone.allowRepairReview || p.ezone.allowCreateBranch) throw Error();
  } catch {throw Error('Invalid intake binding or credentials. Check the deployment guide.');}
}
