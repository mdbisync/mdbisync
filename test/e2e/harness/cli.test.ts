import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { HarnessReport } from './report.ts';

it('creates scenario run folders and evidence under the CLI working directory for relative paths', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'harness-cli-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('./cli.ts', import.meta.url));
  const { stderr } = await promisify(execFile)(process.execPath, [
    cli, 'run', '--ids', 'L0-04', '--out', 'output/report', '--evidence-dir', 'output/evidence',
  ], {
    cwd,
    timeout: 30_000,
    env: {
      PATH: process.env.PATH,
      TMPDIR: cwd,
      TMP: cwd,
      TEMP: cwd,
      MDBISYNC_TEST_CONFIG_DIR: cwd,
      MDBISYNC_HARNESS_STATE_DIR: join(cwd, 'state'),
    },
  });

  const outDir = join(cwd, 'output/report');
  const report = JSON.parse(readFileSync(join(outDir, 'report.json'), 'utf8')) as HarnessReport;
  assert.equal(report.results.length, 1);
  const [result] = report.results;
  assert.equal(result?.id, 'L0-04');
  assert.equal(result.result, 'pass');
  assert.ok(existsSync(join(outDir, 'runs', `${result.id}-${result.runId}`, 'harness.log')));
  assert.ok(stderr.includes(`report: ${join(outDir, 'report.md')}`));
  const evidenceDir = join(cwd, 'output/evidence', report.harnessRunId);
  assert.ok(existsSync(join(evidenceDir, 'summary.md')));
  assert.ok(stderr.includes(`evidence: ${evidenceDir}`));
});
