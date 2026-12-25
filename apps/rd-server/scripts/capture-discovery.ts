import { captureDiscovery } from '../src/discovery/public';

// Run on an online collector without either snapshot variable. Redirect stdout to a new file.
const snapshot=await captureDiscovery(new AbortController().signal);
const missing=snapshot.entries.filter(e=>!e.items.length);
if(missing.length)console.error('部分公开来源未取得可用资料',missing.map(e=>e.source));
process.stdout.write(JSON.stringify(snapshot)+'\n');
