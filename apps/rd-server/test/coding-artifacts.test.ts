import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { reviewAdditions, reviewContext } from '../src/control-plane/candidate-review';
import { reviewBuiltinImports } from '../src/control-plane/review-imports';
import { captureCodingArtifacts, persistedCodingArtifacts } from '../src/coding-artifacts';
import { executeProjectCommand } from '../src/commands';
import { sanitizeEvidenceBatch, sanitizeEvidenceText } from '../src/evidence-text';
import { gitOk } from '../src/git';
import { ensureSeedRepo } from '../src/workspace';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'rd-artifacts-'));
  const home = join(dir, 'home'); mkdirSync(home);
  const repo = ensureSeedRepo(join(dir, 'repo'));
  // The fixture deletes this repository as soon as the assertions finish.
  gitOk(repo.path, ['config', '--local', 'maintenance.auto', 'false'], home);
  gitOk(repo.path, ['config', '--local', 'gc.auto', '0'], home);
  const commit = () => { gitOk(repo.path, ['add', '.'], home); gitOk(repo.path, ['commit', '-m', 'candidate'], home); return gitOk(repo.path, ['rev-parse', 'HEAD'], home); };
  return { dir, home, repo, commit, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe('bounded immutable coding artifacts', () => {
  it('pins omitted built-in imports to the candidate without reading the live file into a review', () => {
    const f=fixture();
    try {
      const path=join(f.repo.path,'src/check.mjs');
      const source=[
        "import verify from 'node:assert/strict';",
        "import * as fs from 'node:fs';",
        "import unused from 'node:path';",
        "import extra from './local.mjs';",
        "// private note from an unchanged line",
        'const v = 0;', '', '', '', 'export { v };',
      ].join('\n')+'\n';
      writeFileSync(path,source);
      const baseSha=f.commit();
      writeFileSync(path,source+"verify.equal(v, 0); fs.stat('file'); extra.one();\n");
      const sha=f.commit();
      const material = captureCodingArtifacts({cwd:f.repo.path,home:f.home,baseSha,commitSha:sha});
      const additions=reviewAdditions(material);
      expect(material.patch.text).not.toContain('node:assert');
      writeFileSync(path,"import verify from 'node:assert';\n");
      const sourceRef={workspace_path:f.repo.path,home_path:f.home};
      const hints=reviewBuiltinImports(sourceRef,sha,additions);
      expect(hints).toEqual([
        {change:1,line:1,name:'verify',module:'node:assert/strict'},
        {change:1,line:2,name:'fs',module:'node:fs'},
      ]);
      expect(reviewBuiltinImports(sourceRef,baseSha,additions)).toEqual([]);
      expect(reviewBuiltinImports(sourceRef,'HEAD',additions)).toEqual([]);
      expect(reviewBuiltinImports({...sourceRef,workspace_path:null},sha,additions)).toEqual([]);
      const context=reviewContext({reviewer:'评审',role:'检查',duty:'静态检查',title:'核对边界',acceptance:[],checks:[]},
        material.patch.text,additions,hints)!;
      expect(JSON.parse(context.text).builtinImports).toEqual(hints);
      expect(context.text).not.toMatch(/private note|local\.mjs|node:path|import verify/);
    } finally { f.cleanup(); }
  });

  it('does not infer imports from comments, non-builtins or different source lines', () => {
    const f=fixture();
    try {
      const path=join(f.repo.path,'src/lines.js');
      const source=[
        '/*', "import fake from 'node:fs';", '*/',
        "import other from 'node:private';", '', '', '', '', 'fake.stat(); other.fn();',
      ];
      writeFileSync(path,source.join('\n'));
      const sha=f.commit();
      const ref={workspace_path:f.repo.path,home_path:f.home};
      const line={path:'src/lines.js',line:9,text:source[8]!,change:1,omittedPrefix:5,patchIndex:9};
      expect(reviewBuiltinImports(ref,sha,[line])).toEqual([]);
      expect(reviewBuiltinImports(ref,sha,[{...line,path:'../lines.js'}])).toEqual([]);
      source.splice(0,4,"import other from 'node:private';",'','','');
      writeFileSync(path,source.join('\n'));
      expect(reviewBuiltinImports(ref,f.commit(),[line])).toEqual([]);
      source[0]="import other from 'node:fs';";
      writeFileSync(path,source.join('\n'));
      const valid=f.commit();
      expect(reviewBuiltinImports(ref,valid,[line])).toEqual([{change:1,line:1,name:'other',module:'node:fs'}]);
      expect(reviewBuiltinImports(ref,valid,[{...line,text:'other.absent()'}])).toEqual([]);
      const blob=gitOk(f.repo.path,['rev-parse',valid+':'+line.path],f.home);
      gitOk(f.repo.path,['update-index','--cacheinfo','120000,'+blob+','+line.path],f.home);
      gitOk(f.repo.path,['commit','-m','mode only'],f.home);
      const link=gitOk(f.repo.path,['rev-parse','HEAD'],f.home);
      expect(reviewBuiltinImports(ref,link,[line])).toEqual([]);
    } finally { f.cleanup(); }
  });

  it('keeps an ordinary unredacted patch applicable to its frozen baseline', () => {
    const f = fixture();
    try {
      writeFileSync(join(f.repo.path, 'src/example.txt'), 'reviewable source\n');
      writeFileSync(join(f.repo.path, 'src/policy.ts'), [
        '/** JSDoc header for /api/fetch-url policy */',
        'export interface UrlCredentials { username: string; password: string; token?: string | null }',
        'export const SCHEME_RE = /^[a-z][a-z0-9+.-]*:\\/\\//i;',
        '',
      ].join('\n'));
      const result = captureCodingArtifacts({ cwd: f.repo.path, home: f.home, baseSha: f.repo.sha, commitSha: f.commit() });
      expect(result.patch).toMatchObject({ status: 'available', truncated: false, redacted: false });
      expect(result.patch.text).toContain('password: string;');
      expect(result.patch.text).toContain('/api/fetch-url');
      expect(result.patch.text).not.toContain('[LOCAL_PATH]');
      expect(result.patch.text).not.toContain('[REDACTED]');
      const patchPath = join(f.dir, 'candidate.patch'); writeFileSync(patchPath, result.patch.text);
      gitOk(f.repo.path, ['checkout', '--detach', f.repo.sha], f.home);
      expect(gitOk(f.repo.path, ['apply', '--check', patchPath], f.home)).toBe('');
    } finally { f.cleanup(); }
  });

  it('captures the exact candidate and honest binary counts after HEAD advances', () => {
    const f = fixture();
    try {
      writeFileSync(join(f.repo.path, 'src/feature.txt'), 'verified candidate\n');
      writeFileSync(join(f.repo.path, 'src/data.bin'), Buffer.from([0, 1, 2, 3]));
      const candidate = f.commit();
      writeFileSync(join(f.repo.path, 'src/feature.txt'), 'unverified later head\n'); f.commit();
      const result = captureCodingArtifacts({ cwd: f.repo.path, home: f.home, baseSha: f.repo.sha, commitSha: candidate });
      expect(result.status).toBe('available');
      expect(result.commitSha).toBe(candidate);
      expect(result.totals).toEqual({ files: 2, additions: 1, deletions: 0, binaryFiles: 1 });
      expect(result.files.find((file) => file.binary)).toMatchObject({ path: 'src/data.bin', additions: null, deletions: null });
      expect(result.patch.text).toContain('+verified candidate');
      expect(result.patch.text).not.toContain('unverified later head');
      expect(result.patch.redacted).toBe(false);
      expect(result.patch.truncated).toBe(false);
      expect(persistedCodingArtifacts(result, f.repo.sha, candidate)).toEqual(result);
      expect(persistedCodingArtifacts(result, f.repo.sha, 'f'.repeat(40)).reason).toBe('evidence_binding_mismatch');
    } finally { f.cleanup(); }
  });

  it('does not pretend an oversized patch or file list is complete', () => {
    const f = fixture();
    try {
      for (let i = 0; i < 205; i++) writeFileSync(join(f.repo.path, `src/file-${i}.txt`), `line ${i}\n`);
      writeFileSync(join(f.repo.path, 'src/large.txt'), 'long source line\n'.repeat(20000));
      const result = captureCodingArtifacts({ cwd: f.repo.path, home: f.home, baseSha: f.repo.sha, commitSha: f.commit() });
      expect(result.status).toBe('available');
      expect(result.files).toHaveLength(200);
      expect(result.filesTruncated).toBe(true);
      expect(result.totals?.files).toBe(206);
      expect(result.patch.status).toBe('available');
      expect(result.patch.truncated).toBe(true);
      expect(Buffer.byteLength(result.patch.text)).toBeLessThanOrEqual(65536);
    } finally { f.cleanup(); }
  });

  it('withholds sensitive file contents, binary-only patches and unavailable Git objects explicitly', () => {
    const f = fixture();
    try {
      writeFileSync(join(f.repo.path, 'src/.env'), 'PRIVATE_VALUE=do-not-publish-this\n');
      const sensitive = captureCodingArtifacts({ cwd: f.repo.path, home: f.home, baseSha: f.repo.sha, commitSha: f.commit() });
      expect(sensitive.patch).toMatchObject({ status: 'unavailable', text: '', redacted: true, reason: 'sensitive_content' });
      const previous = gitOk(f.repo.path, ['rev-parse', 'HEAD'], f.home);
      writeFileSync(join(f.repo.path, 'src/data.bin'), Buffer.from([0, 1, 2, 3]));
      expect(captureCodingArtifacts({ cwd: f.repo.path, home: f.home, baseSha: previous, commitSha: f.commit() }).patch.reason).toBe('binary_only');
      expect(captureCodingArtifacts({ cwd: f.repo.path, home: f.home, baseSha: f.repo.sha, commitSha: 'f'.repeat(40) })).toMatchObject({ status: 'unavailable', totals: null, patch: { status: 'unavailable' } });
    } finally { f.cleanup(); }
  });

  it('applies the same redaction and byte limits to a batch, including credentials rotated between reads', () => {
    const previous = process.env.RD_ARTIFACT_API_KEY;
    const options = { maxBytes: 50 };
    try {
      for (const token of ['sample/alpha value', 'sample/beta value']) {
        process.env.RD_ARTIFACT_API_KEY = token;
        const values = [token, encodeURIComponent(token), '检查 /home/demo/example', '边界'.repeat(20), ''];
        const result = sanitizeEvidenceBatch(values, options);
        expect(result).toEqual(values.map(value => sanitizeEvidenceText(value, options)));
        expect(result.slice(0, 2).map(row => row.text)).toEqual(['[REDACTED]', '[REDACTED]']);
        expect(result[2]?.text).not.toContain('/home/demo');
        expect(result[3]?.truncated).toBe(true);
      }
    } finally {
      if (previous === undefined) delete process.env.RD_ARTIFACT_API_KEY;
      else process.env.RD_ARTIFACT_API_KEY = previous;
    }
  });

  it('removes credentials, host paths and terminal controls before retaining text', () => {
    const prior = process.env.RD_ARTIFACT_API_KEY;
    const secret = 'synthetic-parent-credential-987654';
    process.env.RD_ARTIFACT_API_KEY = secret;
    try {
      const result = sanitizeEvidenceText(`raw ${secret}\nBearer abcdefghijklmnop\npassword="synthetic-password"\nhttps://user:password@host.invalid/path\n/Users/example/private/file\nC:\\Users\\example\\private.txt\n\u001b[31mreadable failure\u001b[0m\u0000`, { maxBytes: 16384 });
      expect(result.redacted).toBe(true);
      for (const value of [secret, 'abcdefghijklmnop', 'synthetic-password', 'user:password', '/Users/example', 'C:\\Users', '\u001b', '\u0000']) expect(result.text).not.toContain(value);
      expect(result.text).toContain('readable failure');
      expect(sanitizeEvidenceText('password-fragment\nnext safe line\n', { maxBytes: 16384, truncated: true, startsMidLine: true }).text).toBe('next safe line\n');
      expect(sanitizeEvidenceText('pass\u001b[31mword=hidden-with-ansi', { maxBytes: 16384 }).text).not.toContain('hidden-with-ansi');
      expect(sanitizeEvidenceText('partial-key-payload\n-----END PRIVATE KEY-----\nsafe', { maxBytes: 16384, truncated: true }).text).not.toContain('partial-key-payload');
      expect(sanitizeEvidenceText('postgres://user:database-password@host.invalid/db\npassphrase=private-phrase', { maxBytes: 16384 }).text).not.toMatch(/database-password|private-phrase/);
    } finally { if (prior === undefined) delete process.env.RD_ARTIFACT_API_KEY; else process.env.RD_ARTIFACT_API_KEY = prior; }
  });

  it('persists actual stdout/stderr with bounded and sanitized output, including failure', async () => {
    const f = fixture();
    try {
      writeFileSync(join(f.repo.path, 'test/log.mjs'), "console.log('actual stdout');console.error('actual failure password=synthetic-secret');console.log(process.cwd());console.log('x'.repeat(20000));process.exit(1);\n");
      const result = await executeProjectCommand({ id: 'log-test', kind: 'test', command: 'node test/log.mjs', cwd: '.', required: true, timeoutMs: 3000, resultFormat: 'exit_code' }, { cwd: f.repo.path, home: f.home });
      expect(result.status).toBe('fail');
      expect(result.log).toMatchObject({ status: 'available', truncated: true, redacted: true });
      expect(result.log?.text).toContain('actual stdout');
      expect(result.log?.text).toContain('actual failure');
      expect(result.log?.text).not.toContain('synthetic-secret');
      expect(result.log?.text).not.toContain(f.dir);
      expect(Buffer.byteLength(result.log!.text)).toBeLessThanOrEqual(16384);
    } finally { f.cleanup(); }
  });
});
