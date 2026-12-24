import { setImmediate } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { removeTestDir, tempServer } from './helpers';

function signal() {
  let done!: () => void;
  const promise = new Promise<void>(resolve=>{ done=resolve; });
  return { done,promise };
}

it('drains the workbench refresh when its browser disconnects during server shutdown', async () => {
  const server=tempServer({authToken:'local-test'});
  const { app,cp }=server;
  const started=signal(), finishing=signal(), resume=signal(), completed=signal();
  const overview=cp.overview.bind(cp);
  let problem:unknown;
  cp.overview=async (...args)=>{
    started.done();
    await resume.promise;
    try { return await overview(...args); }
    catch (error) { problem=error; throw error; }
    finally { completed.done(); }
  };
  let shutdown:Promise<void>|undefined;
  try {
    app.addHook('onClose',async()=>{ finishing.done(); });
    await server.ready;
    const origin=await app.listen({host:'127.0.0.1',port:0});
    const abort=new AbortController();
    const request=fetch(origin+'/api/overview',{signal:abort.signal,headers:{authorization:'Bearer local-test'}});
    await Promise.race([started.promise,request.then(()=>{throw new Error('overview did not start');})]);
    abort.abort();
    await expect(request).rejects.toMatchObject({name:'AbortError'});
    shutdown=server.release();
    await finishing.promise;
    await setImmediate();
    resume.done();
    await Promise.all([completed.promise,shutdown]);
    expect(problem).toBeUndefined();
  } finally {
    resume.done();
    await (shutdown ?? server.release());
    removeTestDir(server.dir);
  }
});
