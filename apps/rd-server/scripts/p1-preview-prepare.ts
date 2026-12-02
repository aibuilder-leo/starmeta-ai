import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { prepareP1PreviewSnapshot } from '../src/p1/preview-snapshot';

try {
  const { values } = parseArgs({ options: {
    source: { type: 'string' }, 'shadow-dir': { type: 'string' }, 'viewers-file': { type: 'string' },
  } });
  if (!values.source || !values['shadow-dir'] || !values['viewers-file']) throw new Error('p1_preview_arguments_required');
  await prepareP1PreviewSnapshot({
    sourcePath: values.source, shadowDir: values['shadow-dir'],
    viewers: JSON.parse(readFileSync(values['viewers-file'], 'utf8')),
  });
  process.stdout.write('P1 preview snapshot prepared.\n');
} catch (error) {
  const code = error instanceof Error && /^p1_preview_[a-z_]+$/.test(error.message) ? error.message : 'p1_preview_prepare_failed';
  process.stderr.write(code + '\n');
  process.exitCode = 1;
}
