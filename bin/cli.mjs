#!/usr/bin/env node
import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { BILIBILI_EDIT_URL } from '../src/adapters/bilibili.mjs';
import { XHS_PUBLISH_URL } from '../src/adapters/xiaohongshu.mjs';
import { connectOrLaunchBrowser } from '../src/core/browser.mjs';
import { countVisualChars, parsePostFile } from '../src/core/post-parser.mjs';
import { checkPlatformLogin, runPublish } from '../src/core/runner.mjs';
import { SUPPORTED_PLATFORMS, validatePost } from '../src/core/validator.mjs';
import { startUiServer } from '../src/ui/server.mjs';

const THIS_FILE = fsSync.realpathSync(fileURLToPath(import.meta.url));
const SCRIPT_DIR = path.dirname(THIS_FILE);
export const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
export const DEFAULT_PROFILE_DIR = path.resolve(REPO_ROOT, '.profiles', 'chrome');
export const DEFAULT_DEBUG_DIR = path.resolve(REPO_ROOT, 'debug');
export const DEFAULT_TMP_DIR = path.resolve(REPO_ROOT, 'tmp');

const HELP_TEXT = `bili-xhs - Prefill and publish graphic posts to Bilibili & Xiaohongshu

Usage:
  bili-xhs <command> [options]

Commands:
  login                        Launch/reuse persistent Chrome and open login tabs
  check                        Probe Bilibili & Xiaohongshu login state
  validate <file>              Parse and pre-flight validate a Markdown/JSON post
  publish <file>               Prefill (default) or publish a post to selected platforms
  ui                           Start loopback-only local Web UI (127.0.0.1)

Options:
  -p, --platforms <list>       Comma-separated platforms (bilibili,xiaohongshu)
      --publish                Actually click Publish button (default is safe prefill)
      --auto-trim              Auto-trim over-limit titles with warnings
      --cdp <url>              Connect to an existing Chrome CDP endpoint
      --keep-open              Keep newly opened tabs open after --publish succeeds
      --chrome-path <path>     Explicit Chrome/Edge executable path (auto-launch)
      --timeout <ms>           Operation timeout in milliseconds
      --port <number>          Web UI port on 127.0.0.1 (default: 3456)
      --json                   Emit machine-readable JSON output
  -h, --help                   Show this help message

Exit Codes:
  0  Success
  1  Validation error, invalid arguments, or execution failure
  2  AUTH_REQUIRED or CAPTCHA_REQUIRED (complete manually in open browser tab)
`;

function parsePlatformsOption(rawPlatforms, { strict = false } = {}) {
  if (!rawPlatforms || rawPlatforms.length === 0) {
    return undefined;
  }
  const items = rawPlatforms
    .flatMap((entry) => String(entry).split(/[,，\s]+/))
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  if (items.length === 0) {
    throw new Error('At least one platform must be specified when --platforms is provided (expected "bilibili" or "xiaohongshu").');
  }

  const deduped = [];
  const seen = new Set();
  for (const item of items) {
    if (strict && !SUPPORTED_PLATFORMS.has(item)) {
      throw new Error(`Unsupported platform "${item}". Expected "bilibili" or "xiaohongshu".`);
    }
    if (!seen.has(item)) {
      seen.add(item);
      deduped.push(item);
    }
  }
  return deduped;
}

function parseTimeoutOption(rawTimeout) {
  if (rawTimeout === undefined) return undefined;
  const num = Number(rawTimeout);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Invalid --timeout "${rawTimeout}". Expected a positive number of milliseconds.`);
  }
  return Math.floor(num);
}

function formatValidateHuman(validation) {
  const lines = [];
  lines.push(validation.ok ? 'Validation: PASS' : 'Validation: FAIL');

  if (validation.warnings.length > 0) {
    lines.push('');
    lines.push('Warnings:');
    for (const w of validation.warnings) {
      lines.push(`  - ${w}`);
    }
  }

  if (validation.errors.length > 0) {
    lines.push('');
    lines.push('Errors:');
    for (const e of validation.errors) {
      lines.push(`  - ${e}`);
    }
  }

  const r = validation.resolved;
  if (r) {
    lines.push('');
    lines.push(`Platforms : ${r.platforms.join(', ') || '(none)'}`);
    if (r.platforms.includes('bilibili')) {
      lines.push(`Bilibili  : "${r.bili.title}" (${countVisualChars(r.bili.title)}/30), tags=${r.bili.tags.length}, images=${r.bili.images.length}, pos=${r.bili.imagePosition}`);
    }
    if (r.platforms.includes('xiaohongshu')) {
      lines.push(`XHS       : "${r.xhs.title}" (${countVisualChars(r.xhs.title)}/20), tags=${r.xhs.tags.length}, images=${r.xhs.images.length}`);
    }
    lines.push(`Body chars: ${countVisualChars(r.body)}`);
  }

  return `${lines.join('\n')}\n`;
}

function formatReceiptsHuman(result, warnings = []) {
  const lines = [];
  lines.push(`Mode: ${result.mode} | OK: ${result.ok} | Duration: ${result.totalDurationMs} ms`);

  if (warnings.length > 0) {
    lines.push('');
    lines.push('Warnings:');
    for (const w of warnings) {
      lines.push(`  - ${w}`);
    }
  }

  lines.push('');
  lines.push('Receipts:');
  for (const r of result.results) {
    lines.push(
      `  [${r.status}] ${r.platform} | title="${r.title}" | images=${r.imageCount} | ${r.durationMs}ms | ${r.message}`
    );
    if (r.url) {
      lines.push(`    url: ${r.url}`);
    }
    if (r.debugScreenshot) {
      lines.push(`    screenshot: ${r.debugScreenshot}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function computePublishExitCode(result) {
  if (result?.ok) return 0;
  const statuses = (result?.results || []).map((r) => r?.status);
  if (statuses.some((s) => s === 'FAILED')) return 1;
  if (statuses.some((s) => s === 'AUTH_REQUIRED' || s === 'CAPTCHA_REQUIRED')) return 2;
  return 1;
}

async function handleLogin({ platforms, cdpUrl, chromePath, timeoutMs, json, connectFn, writeOut }) {
  const targetPlatforms = platforms ?? ['bilibili', 'xiaohongshu'];
  if (!Array.isArray(targetPlatforms) || targetPlatforms.length === 0) {
    throw new Error('At least one platform must be specified.');
  }
  const urls = {
    bilibili: BILIBILI_EDIT_URL,
    xiaohongshu: XHS_PUBLISH_URL
  };

  const session = await connectFn({
    cdpUrl,
    profileDir: DEFAULT_PROFILE_DIR,
    chromePath
  });

  const opened = [];
  try {
    for (const platform of targetPlatforms) {
      const targetUrl = urls[platform];
      const page = await session.context.newPage();
      await page.goto(targetUrl, {
        waitUntil: 'domcontentloaded',
        timeout: timeoutMs ?? 15000
      });
      opened.push({ platform, url: page.url() });
    }
  } finally {
    await session.disconnect().catch(() => {});
  }

  if (json) {
    writeOut(`${JSON.stringify({
      ok: true,
      mode: session.mode,
      cdpUrl: session.cdpUrl,
      profileDir: DEFAULT_PROFILE_DIR,
      opened
    }, null, 2)}\n`);
  } else {
    writeOut(`Browser ready (${session.mode}) at ${session.cdpUrl}\n`);
    writeOut(`Profile dir: ${DEFAULT_PROFILE_DIR}\n`);
    for (const item of opened) {
      writeOut(`  - ${item.platform}: ${item.url}\n`);
    }
    writeOut('Complete QR/login in the open Chrome window, then run "bili-xhs check".\n');
  }
  return 0;
}

async function handleCheck({ platforms, cdpUrl, chromePath, timeoutMs, json, checkLoginFn, writeOut }) {
  const targetPlatforms = platforms ?? ['bilibili', 'xiaohongshu'];
  if (!Array.isArray(targetPlatforms) || targetPlatforms.length === 0) {
    throw new Error('At least one platform must be specified.');
  }
  const statuses = await checkLoginFn({
    platforms: targetPlatforms,
    cdpUrl,
    profileDir: DEFAULT_PROFILE_DIR,
    chromePath,
    timeoutMs: timeoutMs ?? 15000
  });

  const allLoggedIn = Object.values(statuses).every((s) => s?.loggedIn === true);
  if (json) {
    writeOut(`${JSON.stringify({ ok: allLoggedIn, statuses }, null, 2)}\n`);
  } else {
    for (const [platform, info] of Object.entries(statuses)) {
      const state = info?.loggedIn ? 'LOGGED_IN' : 'AUTH_REQUIRED';
      writeOut(`  ${platform.padEnd(12)} ${state.padEnd(14)} ${info?.url ?? ''}\n`);
    }
  }
  return allLoggedIn ? 0 : 2;
}

async function handleValidate({ filePath, platforms, autoTrim, json, writeOut }) {
  if (!filePath) {
    throw new Error('Missing <file> argument. Usage: bili-xhs validate <file>');
  }
  const parsed = await parsePostFile(filePath);
  const validation = validatePost(parsed, { platforms, autoTrim });

  if (json) {
    writeOut(`${JSON.stringify({
      ok: validation.ok,
      errors: validation.errors,
      warnings: validation.warnings,
      resolved: validation.resolved
    }, null, 2)}\n`);
  } else {
    writeOut(formatValidateHuman(validation));
  }
  return validation.ok ? 0 : 1;
}

async function handlePublish({
  filePath,
  platforms,
  publish,
  autoTrim,
  cdpUrl,
  chromePath,
  keepOpen,
  timeoutMs,
  json,
  runPublishFn,
  writeOut
}) {
  if (!filePath) {
    throw new Error('Missing <file> argument. Usage: bili-xhs publish <file>');
  }

  const mode = publish ? 'publish' : 'prefill';
  const parsed = await parsePostFile(filePath);
  const validation = validatePost(parsed, { platforms, autoTrim });

  if (!validation.ok) {
    if (json) {
      writeOut(`${JSON.stringify({
        ok: false,
        mode,
        stage: 'validate',
        errors: validation.errors,
        warnings: validation.warnings,
        resolved: validation.resolved
      }, null, 2)}\n`);
    } else {
      writeOut(formatValidateHuman(validation));
    }
    return 1;
  }

  const result = await runPublishFn({
    resolvedPost: validation.resolved,
    mode,
    cdpUrl,
    profileDir: DEFAULT_PROFILE_DIR,
    chromePath,
    debugDir: DEFAULT_DEBUG_DIR,
    keepOpen,
    timeoutMs
  });

  if (json) {
    writeOut(`${JSON.stringify({
      ok: result.ok,
      mode: result.mode,
      warnings: validation.warnings,
      results: result.results,
      totalDurationMs: result.totalDurationMs
    }, null, 2)}\n`);
  } else {
    writeOut(formatReceiptsHuman(result, validation.warnings));
  }

  return computePublishExitCode(result);
}

async function handleUi({ portRaw, startUiFn, writeOut }) {
  const port = Number(portRaw ?? '3456');
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid --port "${portRaw}". Expected integer 0..65535.`);
  }

  const instance = await startUiFn({
    port,
    host: '127.0.0.1',
    tmpDir: DEFAULT_TMP_DIR,
    profileDir: DEFAULT_PROFILE_DIR,
    debugDir: DEFAULT_DEBUG_DIR
  });

  writeOut(`bili-xhs Web UI listening on ${instance.url}\n`);
  writeOut(`Temp uploads dir: ${DEFAULT_TMP_DIR}\n`);
  writeOut('Press Ctrl+C to stop.\n');

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await instance.close().catch(() => {});
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  await new Promise((resolve) => {
    instance.server.once('close', resolve);
  });
  return 0;
}

/**
 * Execute the CLI with injectable dependencies and writers (for unit testing or direct entry).
 */
export async function executeCli(rawArgs = process.argv.slice(2), deps = {}) {
  const connectFn = deps.connectFn ?? connectOrLaunchBrowser;
  const checkLoginFn = deps.checkLoginFn ?? checkPlatformLogin;
  const runPublishFn = deps.runPublishFn ?? runPublish;
  const startUiFn = deps.startUiFn ?? startUiServer;
  const writeOut = deps.writeOut ?? ((text) => process.stdout.write(text));
  const writeErr = deps.writeErr ?? ((text) => process.stderr.write(text));

  const wantsJson = rawArgs.includes('--json');

  try {
    const { values, positionals } = parseArgs({
      args: rawArgs,
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: 'boolean', short: 'h', default: false },
        platforms: { type: 'string', short: 'p', multiple: true },
        publish: { type: 'boolean', default: false },
        'auto-trim': { type: 'boolean', default: false },
        cdp: { type: 'string' },
        'keep-open': { type: 'boolean', default: false },
        'chrome-path': { type: 'string' },
        timeout: { type: 'string' },
        port: { type: 'string', default: '3456' },
        json: { type: 'boolean', default: false }
      }
    });

    const command = positionals[0];

    if (values.help || command === 'help' || !command) {
      writeOut(HELP_TEXT);
      return 0;
    }

    const json = Boolean(values.json);
    const timeoutMs = parseTimeoutOption(values.timeout);

    if (command === 'login') {
      const platforms = parsePlatformsOption(values.platforms, { strict: true });
      return await handleLogin({
        platforms,
        cdpUrl: values.cdp,
        chromePath: values['chrome-path'],
        timeoutMs,
        json,
        connectFn,
        writeOut
      });
    }

    if (command === 'check') {
      const platforms = parsePlatformsOption(values.platforms, { strict: true });
      return await handleCheck({
        platforms,
        cdpUrl: values.cdp,
        chromePath: values['chrome-path'],
        timeoutMs,
        json,
        checkLoginFn,
        writeOut
      });
    }

    if (command === 'validate') {
      const platforms = parsePlatformsOption(values.platforms, { strict: false });
      return await handleValidate({
        filePath: positionals[1],
        platforms,
        autoTrim: Boolean(values['auto-trim']),
        json,
        writeOut
      });
    }

    if (command === 'publish') {
      const platforms = parsePlatformsOption(values.platforms, { strict: false });
      return await handlePublish({
        filePath: positionals[1],
        platforms,
        publish: Boolean(values.publish),
        autoTrim: Boolean(values['auto-trim']),
        cdpUrl: values.cdp,
        chromePath: values['chrome-path'],
        keepOpen: Boolean(values['keep-open']),
        timeoutMs,
        json,
        runPublishFn,
        writeOut
      });
    }

    if (command === 'ui') {
      return await handleUi({
        portRaw: values.port,
        startUiFn,
        writeOut
      });
    }

    throw new Error(`Unknown command "${command}". Run "bili-xhs --help" for usage.`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (wantsJson) {
      writeOut(`${JSON.stringify({ ok: false, errors: [message], error: message }, null, 2)}\n`);
    } else {
      writeErr(`Error: ${message}\n`);
    }
    return 1;
  }
}

const isDirectExecution = (() => {
  if (!process.argv[1]) return false;
  try {
    return fsSync.realpathSync(path.resolve(process.argv[1])) === THIS_FILE;
  } catch {
    return false;
  }
})();

if (isDirectExecution) {
  executeCli().then((code) => {
    process.exitCode = code;
  });
}
