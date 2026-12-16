import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('.gitignore ignores sensitive runtime directories and logs', async () => {
  const gitignore = await fs.readFile(path.join(REPO_ROOT, '.gitignore'), 'utf8');
  const lines = gitignore
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (const required of ['.profiles/', 'debug/', 'tmp/', 'node_modules/', '.env', '*.log', '.superpowers/', 'docs/superpowers/']) {
    assert.ok(lines.includes(required), `.gitignore must include ${required}`);
  }
});

test('examples/sample-post.md contains no credentials or personal schedules', async () => {
  const sample = await fs.readFile(path.join(REPO_ROOT, 'examples', 'sample-post.md'), 'utf8');
  const forbiddenPatterns = [
    /SESSDATA/i,
    /cookie/i,
    /token=/i,
    /bili_jct/i,
    /password\s*[:=]/i,
    /\b1[3-9]\d{9}\b/,
    /每日日程|私人计划|作息表/
  ];

  for (const pattern of forbiddenPatterns) {
    assert.equal(pattern.test(sample), false, `Sample post matched forbidden pattern: ${pattern}`);
  }
});

test('package.json restricts runtime dependencies to playwright-core and yaml', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const deps = Object.keys(pkg.dependencies || {}).sort();
  assert.deepEqual(deps, ['playwright-core', 'yaml']);
  assert.equal(pkg.type, 'module');
});

test('tracked public text files contain zero private workspace, user path, or email references', async () => {
  const { stdout } = await execFileAsync('git', ['ls-files', '-z'], {
    cwd: REPO_ROOT,
    encoding: 'utf8'
  });

  const trackedFiles = stdout
    .split('\0')
    .map((entry) => entry.trim())
    .filter(Boolean);

  assert.ok(trackedFiles.length > 0, 'Expected git ls-files to return tracked repository files');
  assert.equal(
    trackedFiles.some((file) => file.startsWith('docs/superpowers/') || file.startsWith('.superpowers/')),
    false,
    'Private planning/superpowers directories must not be tracked in the public repository'
  );

  const excludedFiles = new Set(['test/security.test.mjs', 'package-lock.json']);
  const binaryExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.pdf', '.zip', '.woff', '.woff2', '.exe', '.dll']);
  const forbiddenPatterns = [
    /MyLIFE/i,
    /C:[\\/]Users[\\/]/i,
    /D:[\\/]Antigravity/i,
    /@qq\.com/i
  ];

  const violations = [];
  for (const relPath of trackedFiles) {
    if (excludedFiles.has(relPath)) continue;
    if (binaryExtensions.has(path.extname(relPath).toLowerCase())) continue;

    const rawBuffer = await fs.readFile(path.join(REPO_ROOT, relPath));
    if (rawBuffer.includes(0)) continue;

    const content = rawBuffer.toString('utf8');
    for (const pattern of forbiddenPatterns) {
      if (pattern.test(content)) {
        violations.push(`${relPath} matched ${pattern}`);
      }
    }
  }

  assert.deepEqual(violations, [], `Public repo privacy guard failed:\n${violations.join('\n')}`);
});
