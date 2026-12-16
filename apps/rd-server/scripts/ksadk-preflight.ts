import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { inspectKsadkConfiguration } from '../src/providers/ksadk-config';
export { inspectKsadkConfiguration };

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const result = inspectKsadkConfiguration(process.env);
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exitCode = result.configurationComplete ? 0 : 2;
}
