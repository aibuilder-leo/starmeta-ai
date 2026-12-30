import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';

const execute = promisify(execFile);
const response = z.object({ code:z.literal(0).optional(), data:z.record(z.string(),z.unknown()) });

// Only the gateway can sign WPS requests and use its mTLS egress. Give each
// CLI process a one-use loopback capability, never the user's OAuth secrets.
export async function runWpsCli(binary:string, args:string[], method:'GET'|'POST', path:string,
  signedRequest:()=>Promise<Record<string,unknown>>) {
  if(!isAbsolute(binary))throw new Error('wps_cli_unavailable');
  const nonce=randomUUID();
  let used=false, failure:unknown;
  const server=createServer(async (req,res)=>{
    if(used || req.headers.authorization!=='Bearer '+nonce || req.method!==method || req.url!==path) {
      res.writeHead(403).end();
      return;
    }
    used=true;
    try {
      const payload=await signedRequest();
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(payload));
    } catch(error) {
      failure=error;
      res.writeHead(502).end();
    }
  });
  const home=await mkdtemp(join(tmpdir(),'wps-cli-'));
  try {
    await new Promise<void>((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
    const addr=server.address();
    if(!addr || typeof addr==='string')throw new Error('wps_cli_unavailable');
    const {stdout}=await execute(binary,[...args,'--token-type','delegated','--output','json','--quiet','--timeout','12s'],{
      cwd:home,timeout:15_000,killSignal:'SIGKILL',maxBuffer:8*1024*1024,
      env:{HOME:home,GOMAXPROCS:'1',GOMEMLIMIT:'48MiB',WPS365_CONFIG_DIR:home,WPS365_ACCESS_TOKEN:nonce,WPS365_API_BASE:'http://127.0.0.1:'+addr.port},
    });
    if(!used || failure)throw new Error('wps_cli_incomplete');
    return response.parse(JSON.parse(stdout)).data;
  } catch {
    // execFile errors can include stdout, stderr and argv.
    throw failure ?? new Error('wps_cli_failed');
  } finally {
    server.close();
    server.closeAllConnections();
    await rm(home,{recursive:true,force:true});
  }
}
