import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  DEFAULT_DEBUG_DIR,
  DEFAULT_PROFILE_DIR,
  executeCli
} from '../bin/cli.mjs';
import { countVisualChars } from '../src/core/post-parser.mjs';
import { startUiServer } from '../src/ui/server.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'bin', 'cli.mjs');
const SAMPLE_POST = path.join(REPO_ROOT, 'examples', 'sample-post.md');
const SAMPLE_COVER = path.join(REPO_ROOT, 'examples', 'sample-cover.png');

async function runCli(args, cwd = REPO_ROOT) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 15000
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? ''
    };
  }
}

test('CLI --help exits 0 and lists all 5 subcommands', async () => {
  const res = await runCli(['--help']);
  assert.equal(res.code, 0, `Expected exit 0, got ${res.code}: ${res.stderr}`);
  for (const cmd of ['login', 'check', 'validate', 'publish', 'ui']) {
    assert.ok(res.stdout.includes(cmd), `Help output must include subcommand "${cmd}"`);
  }
});

test('CLI validate examples/sample-post.md --json exits 0 with resolved payload', async () => {
  const res = await runCli(['validate', 'examples/sample-post.md', '--json'], REPO_ROOT);
  assert.equal(res.code, 0, `Expected exit 0, got ${res.code}: ${res.stderr}`);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.ok, true);
  assert.ok(parsed.resolved);
  assert.deepEqual(parsed.resolved.platforms, ['bilibili', 'xiaohongshu']);
  assert.ok(parsed.resolved.bili.title.length > 0);
  assert.ok(parsed.resolved.xhs.title.length > 0);
  assert.equal(parsed.resolved.bili.images.length, 1);
  assert.equal(parsed.resolved.xhs.images.length, 1);
});

test('CLI validate rejects 25-char title without xhs_title unless --auto-trim is passed', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-xhs-cli-val-'));
  try {
    const imgPath = path.join(tempDir, 'cover.png');
    await fs.copyFile(SAMPLE_COVER, imgPath);

    const title25 = '测试标题长度二十五字测试标题长度二十😂五字一二三四';
    assert.equal(countVisualChars(title25), 25);

    const mdPath = path.join(tempDir, 'long-title.md');
    const mdContent = [
      '---',
      `title: "${title25}"`,
      'images:',
      '  - "./cover.png"',
      '---',
      '',
      '这是正文内容。'
    ].join('\n');
    await fs.writeFile(mdPath, mdContent, 'utf8');

    const failRes = await runCli(['validate', mdPath, '--json'], tempDir);
    assert.notEqual(failRes.code, 0, 'Expected non-zero exit when XHS title exceeds 20 chars');
    const failJson = JSON.parse(failRes.stdout);
    assert.equal(failJson.ok, false);
    assert.ok(failJson.errors.some((e) => e.includes('20')));

    const trimRes = await runCli(['validate', mdPath, '--auto-trim', '--json'], tempDir);
    assert.equal(trimRes.code, 0, `Expected exit 0 with --auto-trim, got ${trimRes.code}: ${trimRes.stderr}`);
    const trimJson = JSON.parse(trimRes.stdout);
    assert.equal(trimJson.ok, true);
    assert.ok(Array.isArray(trimJson.warnings) && trimJson.warnings.length > 0);
    assert.equal(countVisualChars(trimJson.resolved.xhs.title), 20);
    assert.equal(trimJson.resolved.bili.title, title25);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('CLI publish fails pre-flight validation with exit code 1 before launching browser', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-xhs-cli-pub-'));
  try {
    const mdPath = path.join(tempDir, 'invalid.md');
    await fs.writeFile(mdPath, '---\ntitle: "无正文无图"\n---\n', 'utf8');

    const res = await runCli(['publish', mdPath, '--json'], tempDir);
    assert.equal(res.code, 1);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, false);
    assert.ok(Array.isArray(parsed.errors) && parsed.errors.length > 0);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('CLI unknown subcommand exits 1', async () => {
  const res = await runCli(['does-not-exist']);
  assert.equal(res.code, 1);
});

let uiInstance;
let uiTmpDir;
let publishCalls = [];
let checkCalls = [];
let stubPublishBehavior = null;
let samplePngDataUrl = '';

before(async () => {
  const pngBuf = await fs.readFile(SAMPLE_COVER);
  samplePngDataUrl = `data:image/png;base64,${pngBuf.toString('base64')}`;

  uiTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-xhs-ui-tmp-'));
  uiInstance = await startUiServer({
    port: 0,
    host: '0.0.0.0', // Must still bind strictly to 127.0.0.1.
    tmpDir: uiTmpDir,
    runPublishFn: async (args) => {
      const filesExistDuringCall = [];
      for (const imgPath of args.resolvedPost?.xhs?.images ?? []) {
        filesExistDuringCall.push({
          path: imgPath,
          insideTmp: imgPath.startsWith(path.resolve(uiTmpDir) + path.sep),
          exists: fsSync.existsSync(imgPath)
        });
      }
      publishCalls.push({ args, filesExistDuringCall });

      if (typeof stubPublishBehavior === 'function') {
        return await stubPublishBehavior(args);
      }

      const status = args.mode === 'publish' ? 'PUBLISHED' : 'PREFILLED';
      return {
        ok: true,
        mode: args.mode,
        results: args.resolvedPost.platforms.map((platform) => ({
          platform,
          status,
          title: platform === 'bilibili' ? args.resolvedPost.bili.title : args.resolvedPost.xhs.title,
          imageCount: platform === 'bilibili' ? args.resolvedPost.bili.images.length : args.resolvedPost.xhs.images.length,
          durationMs: 12,
          message: `Stub ${status}`,
          url: `http://127.0.0.1/mock/${platform}`,
          debugScreenshot: null
        })),
        totalDurationMs: 24
      };
    },
    checkLoginFn: async (args) => {
      checkCalls.push(args);
      return {
        bilibili: { loggedIn: true, url: 'https://member.bilibili.com/platform/upload/text/new-edit' },
        xiaohongshu: { loggedIn: false, url: 'https://creator.xiaohongshu.com/login' }
      };
    }
  });
});

beforeEach(async () => {
  publishCalls = [];
  checkCalls = [];
  stubPublishBehavior = null;
  const entries = await fs.readdir(uiTmpDir);
  for (const entry of entries) {
    await fs.rm(path.join(uiTmpDir, entry), { recursive: true, force: true });
  }
});

after(async () => {
  if (uiInstance) {
    await uiInstance.close();
  }
  if (uiTmpDir) {
    await fs.rm(uiTmpDir, { recursive: true, force: true });
  }
});

test('Web UI binds strictly to 127.0.0.1 and GET / embeds 32-byte hex CSRF token', async () => {
  const parsedUrl = new URL(uiInstance.url);
  assert.equal(parsedUrl.hostname, '127.0.0.1');
  assert.match(uiInstance.token, /^[0-9a-f]{64}$/);

  const res = await fetch(uiInstance.url);
  assert.equal(res.status, 200);
  const contentType = res.headers.get('content-type') || '';
  assert.match(contentType, /text\/html/);
  const html = await res.text();
  assert.ok(html.includes(uiInstance.token), 'HTML page must embed the per-session CSRF token');
  assert.ok(html.includes('一键预填确认'));
  assert.ok(html.includes('一键直接发布'));
});

test('Web UI rejects /api/publish and /api/validate without valid X-Session-Token with 403', async () => {
  const payload = {
    title: '测试标题',
    body: '测试正文',
    platforms: ['bilibili', 'xiaohongshu'],
    images: [{ name: 'cover.png', type: 'image/png', data: samplePngDataUrl }]
  };

  const noTokenPublish = await fetch(`${uiInstance.url}/api/publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  assert.equal(noTokenPublish.status, 403);

  const badTokenPublish = await fetch(`${uiInstance.url}/api/publish`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Session-Token': '0'.repeat(64)
    },
    body: JSON.stringify(payload)
  });
  assert.equal(badTokenPublish.status, 403);

  const noTokenValidate = await fetch(`${uiInstance.url}/api/validate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  assert.equal(noTokenValidate.status, 403);

  const noTokenCheck = await fetch(`${uiInstance.url}/api/check`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  });
  assert.equal(noTokenCheck.status, 403);

  assert.equal(publishCalls.length, 0);
});

test('Web UI rejects disallowed image extension (.exe) with 400 and leaves zero temp files', async () => {
  const res = await fetch(`${uiInstance.url}/api/publish`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Session-Token': uiInstance.token
    },
    body: JSON.stringify({
      title: '恶意后缀测试',
      body: '正文内容',
      platforms: ['bilibili', 'xiaohongshu'],
      images: [
        {
          name: '../../malware.exe',
          type: 'application/octet-stream',
          data: 'data:application/octet-stream;base64,TVqQAAMAAAA='
        }
      ]
    })
  });

  assert.equal(res.status, 400);
  const data = await res.json();
  assert.equal(data.ok, false);
  assert.equal(publishCalls.length, 0);
  assert.deepEqual(await fs.readdir(uiTmpDir), []);
});

test('Web UI POST /api/validate validates base64 PNG image and cleans up temp uploads', async () => {
  const title25 = '测试标题长度二十五字测试标题长度二十五字一二三四五';
  assert.equal(countVisualChars(title25), 25);

  const res = await fetch(`${uiInstance.url}/api/validate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Session-Token': uiInstance.token
    },
    body: JSON.stringify({
      title: title25,
      autoTrim: true,
      tags: ['#效率工具', '自动化'],
      body: '## 段落\n\n正文内容。',
      platforms: ['bilibili', 'xiaohongshu'],
      images: [{ name: 'cover.png', type: 'image/png', data: samplePngDataUrl }]
    })
  });

  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.ok(Array.isArray(data.warnings) && data.warnings.length > 0);
  assert.equal(countVisualChars(data.resolved.xhs.title), 20);
  assert.equal(data.resolved.bili.title, title25);
  assert.equal(data.resolved.body, '段落\n\n正文内容。');
  assert.deepEqual(await fs.readdir(uiTmpDir), []);
});

test('Web UI POST /api/publish supports prefill (default) and publish modes and cleans up temp uploads', async () => {
  // 1. Default / explicit prefill mode
  const prefillRes = await fetch(`${uiInstance.url}/api/publish`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Session-Token': uiInstance.token
    },
    body: JSON.stringify({
      title: 'Web UI 预填测试',
      xhs_title: '小红书短标题',
      tags: ['工作流', '#自动化'],
      body: '这是 **Web UI** 测试正文。',
      platforms: ['bilibili', 'xiaohongshu'],
      bili_image_position: 'top',
      mode: 'prefill',
      images: [{ name: '../nested/sample-cover.png', type: 'image/png', data: samplePngDataUrl }]
    })
  });

  assert.equal(prefillRes.status, 200);
  const prefillJson = await prefillRes.json();
  assert.equal(prefillJson.ok, true);
  assert.equal(prefillJson.mode, 'prefill');
  assert.equal(prefillJson.results.length, 2);
  assert.equal(prefillJson.results[0].status, 'PREFILLED');
  assert.equal(prefillJson.results[1].status, 'PREFILLED');

  assert.equal(publishCalls.length, 1);
  assert.equal(publishCalls[0].args.mode, 'prefill');
  assert.equal(publishCalls[0].args.resolvedPost.bili.title, 'Web UI 预填测试');
  assert.equal(publishCalls[0].args.resolvedPost.xhs.title, '小红书短标题');
  assert.equal(publishCalls[0].args.resolvedPost.bili.imagePosition, 'top');
  assert.equal(publishCalls[0].args.resolvedPost.body, '这是 Web UI 测试正文。');
  assert.equal(publishCalls[0].filesExistDuringCall.length, 1);
  assert.equal(publishCalls[0].filesExistDuringCall[0].insideTmp, true);
  assert.equal(publishCalls[0].filesExistDuringCall[0].exists, true);
  assert.deepEqual(await fs.readdir(uiTmpDir), []);

  // 2. Explicit publish mode
  const publishRes = await fetch(`${uiInstance.url}/api/publish`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Session-Token': uiInstance.token
    },
    body: JSON.stringify({
      title: 'Web UI 直发测试',
      body: '直发模式正文。',
      platforms: ['bilibili', 'xiaohongshu'],
      mode: 'publish',
      images: [{ name: 'cover.png', type: 'image/png', data: samplePngDataUrl }]
    })
  });

  assert.equal(publishRes.status, 200);
  const publishJson = await publishRes.json();
  assert.equal(publishJson.ok, true);
  assert.equal(publishJson.mode, 'publish');
  assert.equal(publishJson.results[0].status, 'PUBLISHED');
  assert.equal(publishJson.results[1].status, 'PUBLISHED');
  assert.equal(publishCalls.length, 2);
  assert.equal(publishCalls[1].args.mode, 'publish');
  assert.deepEqual(await fs.readdir(uiTmpDir), []);
});

test('Web UI cleans up temp files in finally even when runPublishFn throws', async () => {
  stubPublishBehavior = async () => {
    throw new Error('Simulated runner failure');
  };

  const res = await fetch(`${uiInstance.url}/api/publish`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Session-Token': uiInstance.token
    },
    body: JSON.stringify({
      title: '异常清理测试',
      body: '异常情况必须清理临时文件。',
      platforms: ['bilibili', 'xiaohongshu'],
      images: [{ name: 'cover.png', type: 'image/png', data: samplePngDataUrl }]
    })
  });

  assert.equal(res.status, 500);
  const data = await res.json();
  assert.equal(data.ok, false);
  assert.match(data.error, /Simulated runner failure/);
  assert.deepEqual(await fs.readdir(uiTmpDir), []);
});

test('Web UI POST /api/check invokes checkLoginFn with valid token', async () => {
  const res = await fetch(`${uiInstance.url}/api/check`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Session-Token': uiInstance.token
    },
    body: JSON.stringify({ platforms: ['bilibili', 'xiaohongshu'] })
  });

  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.statuses.bilibili.loggedIn, true);
  assert.equal(data.statuses.xiaohongshu.loggedIn, false);
  assert.equal(checkCalls.length, 1);
});

test('Web UI rejects oversized payload (>35MB) with 413', async () => {
  const res = await fetch(`${uiInstance.url}/api/validate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Session-Token': uiInstance.token
    },
    body: JSON.stringify({
      title: '超大包',
      body: 'a'.repeat(36 * 1024 * 1024)
    })
  });

  assert.equal(res.status, 413);
});

test('Web UI defaults omitted mode to prefill, rejects invalid mode with 400, and embeds valid client script', async () => {
  const pageRes = await fetch(uiInstance.url);
  const html = await pageRes.text();
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'Expected inline script block in index.html');
  assert.doesNotThrow(() => new vm.Script(scriptMatch[1]));

  const defaultRes = await fetch(`${uiInstance.url}/api/publish`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Session-Token': uiInstance.token
    },
    body: JSON.stringify({
      title: '省略模式默认预填',
      body: '默认必须是 prefill 模式。',
      platforms: ['bilibili'],
      images: [{ name: 'cover.png', type: 'image/png', data: samplePngDataUrl }]
    })
  });

  assert.equal(defaultRes.status, 200);
  const defaultJson = await defaultRes.json();
  assert.equal(defaultJson.mode, 'prefill');
  assert.equal(publishCalls.at(-1).args.mode, 'prefill');

  const invalidModeRes = await fetch(`${uiInstance.url}/api/publish`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Session-Token': uiInstance.token
    },
    body: JSON.stringify({
      title: '非法模式',
      body: '正文',
      mode: 'force-skip',
      images: [{ name: 'cover.png', type: 'image/png', data: samplePngDataUrl }]
    })
  });
  assert.equal(invalidModeRes.status, 400);
});

test('CLI executeCli anchors profileDir/debugDir to repo root and handles exit codes 0, 1, and 2', async () => {
  let receivedArgs = null;
  let outBuf = '';
  const exitPrefill = await executeCli(['publish', SAMPLE_POST, '--json'], {
    writeOut: (t) => { outBuf += t; },
    writeErr: () => {},
    runPublishFn: async (args) => {
      receivedArgs = args;
      return {
        ok: true,
        mode: args.mode,
        results: [{ platform: 'bilibili', status: 'PREFILLED', title: 't', imageCount: 1, durationMs: 5, message: 'ok', url: '', debugScreenshot: null }],
        totalDurationMs: 5
      };
    }
  });
  assert.equal(exitPrefill, 0);
  assert.equal(receivedArgs.mode, 'prefill');
  assert.equal(receivedArgs.profileDir, DEFAULT_PROFILE_DIR);
  assert.equal(receivedArgs.debugDir, DEFAULT_DEBUG_DIR);
  assert.equal(JSON.parse(outBuf).mode, 'prefill');

  let authOut = '';
  const exitAuth = await executeCli(['publish', SAMPLE_POST, '--publish', '--json'], {
    writeOut: (t) => { authOut += t; },
    writeErr: () => {},
    runPublishFn: async (args) => ({
      ok: false,
      mode: args.mode,
      results: [
        { platform: 'bilibili', status: 'PUBLISHED', title: 't', imageCount: 1, durationMs: 5, message: 'ok', url: '', debugScreenshot: null },
        { platform: 'xiaohongshu', status: 'AUTH_REQUIRED', title: 't', imageCount: 1, durationMs: 5, message: 'login needed', url: '', debugScreenshot: null }
      ],
      totalDurationMs: 10
    })
  });
  assert.equal(exitAuth, 2);
  assert.equal(JSON.parse(authOut).mode, 'publish');

  const exitFailed = await executeCli(['publish', SAMPLE_POST, '--json'], {
    writeOut: () => {},
    writeErr: () => {},
    runPublishFn: async () => ({
      ok: false,
      mode: 'prefill',
      results: [
        { platform: 'bilibili', status: 'FAILED', title: 't', imageCount: 1, durationMs: 5, message: 'boom', url: '', debugScreenshot: null },
        { platform: 'xiaohongshu', status: 'CAPTCHA_REQUIRED', title: 't', imageCount: 1, durationMs: 5, message: 'captcha', url: '', debugScreenshot: null }
      ],
      totalDurationMs: 10
    })
  });
  assert.equal(exitFailed, 1);

  const checkNotLoggedIn = await executeCli(['check', '--json'], {
    writeOut: () => {},
    writeErr: () => {},
    checkLoginFn: async (args) => {
      assert.equal(args.profileDir, DEFAULT_PROFILE_DIR);
      return {
        bilibili: { loggedIn: true, url: 'https://member.bilibili.com' },
        xiaohongshu: { loggedIn: false, url: 'https://creator.xiaohongshu.com/login' }
      };
    }
  });
  assert.equal(checkNotLoggedIn, 2);

  let loginOut = '';
  const visited = [];
  let disconnected = false;
  const loginCode = await executeCli(['login', '--json'], {
    writeOut: (t) => { loginOut += t; },
    writeErr: () => {},
    connectFn: async (args) => {
      assert.equal(args.profileDir, DEFAULT_PROFILE_DIR);
      return {
        mode: 'profile',
        cdpUrl: 'http://127.0.0.1:9333',
        context: {
          newPage: async () => {
            let currentUrl = 'about:blank';
            return {
              goto: async (u) => {
                currentUrl = u;
                visited.push(u);
              },
              url: () => currentUrl
            };
          }
        },
        disconnect: async () => {
          disconnected = true;
        }
      };
    }
  });
  assert.equal(loginCode, 0);
  assert.equal(disconnected, true);
  assert.equal(visited.length, 2);
  assert.equal(JSON.parse(loginOut).profileDir, DEFAULT_PROFILE_DIR);
});

function rawHttpRequest({ url, method = 'GET', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: parsed.pathname + parsed.search,
        method,
        headers
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8')
          });
        });
      }
    );
    req.on('error', reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

test('CLI check -p "" and login -p "" reject empty platforms with non-zero exit code', async () => {
  const checkCliRes = await runCli(['check', '-p', '', '--json']);
  assert.notEqual(checkCliRes.code, 0, 'bili-xhs check -p "" must exit non-zero');
  const checkJson = JSON.parse(checkCliRes.stdout);
  assert.equal(checkJson.ok, false);

  let checkCalled = false;
  const checkStubExit = await executeCli(['check', '--platforms', ' , ', '--json'], {
    writeOut: () => {},
    writeErr: () => {},
    checkLoginFn: async () => {
      checkCalled = true;
      return {};
    }
  });
  assert.notEqual(checkStubExit, 0);
  assert.equal(checkCalled, false);

  let loginCalled = false;
  const loginStubExit = await executeCli(['login', '-p', '', '--json'], {
    writeOut: () => {},
    writeErr: () => {},
    connectFn: async () => {
      loginCalled = true;
      return {};
    }
  });
  assert.notEqual(loginStubExit, 0);
  assert.equal(loginCalled, false);
});

test('Web UI rejects disallowed Host headers (DNS rebinding) and disallowed Origin headers with 403', async () => {
  const evilHostGet = await rawHttpRequest({
    url: `${uiInstance.url}/`,
    method: 'GET',
    headers: { Host: 'evil.example' }
  });
  assert.equal(evilHostGet.status, 403);
  assert.equal(evilHostGet.text.includes(uiInstance.token), false, 'Rejected Host must never leak CSRF token');

  const wrongPortHostGet = await rawHttpRequest({
    url: `${uiInstance.url}/`,
    method: 'GET',
    headers: { Host: '127.0.0.1:9999' }
  });
  assert.equal(wrongPortHostGet.status, 403);

  const parsedPort = new URL(uiInstance.url).port;
  const localhostHostGet = await rawHttpRequest({
    url: `${uiInstance.url}/`,
    method: 'GET',
    headers: { Host: `localhost:${parsedPort}` }
  });
  assert.equal(localhostHostGet.status, 200);

  const evilOriginPost = await rawHttpRequest({
    url: `${uiInstance.url}/api/publish`,
    method: 'POST',
    headers: {
      Host: `127.0.0.1:${parsedPort}`,
      Origin: 'https://evil.example',
      'Content-Type': 'application/json',
      'X-Session-Token': uiInstance.token
    },
    body: JSON.stringify({
      title: '恶意 Origin 测试',
      body: '正文内容',
      platforms: ['bilibili'],
      images: [{ name: 'cover.png', type: 'image/png', data: samplePngDataUrl }]
    })
  });
  assert.equal(evilOriginPost.status, 403);
  assert.equal(publishCalls.length, 0);
});

test('Web UI returns 405 on non-POST /api/* and 400 on POST /api/publish validation failure', async () => {
  const getApiRes = await fetch(`${uiInstance.url}/api/publish`, {
    method: 'GET',
    headers: { 'X-Session-Token': uiInstance.token }
  });
  assert.equal(getApiRes.status, 405);

  const delApiRes = await fetch(`${uiInstance.url}/api/validate`, {
    method: 'DELETE',
    headers: { 'X-Session-Token': uiInstance.token }
  });
  assert.equal(delApiRes.status, 405);

  const invalidPublishRes = await fetch(`${uiInstance.url}/api/publish`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Session-Token': uiInstance.token
    },
    body: JSON.stringify({
      title: '缺少正文与小红书图片',
      body: '',
      platforms: ['xiaohongshu'],
      images: [{ name: 'cover.png', type: 'image/png', data: samplePngDataUrl }]
    })
  });
  assert.equal(invalidPublishRes.status, 400);
  const invalidJson = await invalidPublishRes.json();
  assert.equal(invalidJson.ok, false);
  assert.ok(Array.isArray(invalidJson.errors) && invalidJson.errors.length > 0);
  assert.equal(publishCalls.length, 0);
  assert.deepEqual(await fs.readdir(uiTmpDir), []);
});

test('Web UI normalizes space/comma/semicolon string tags into deduplicated tag arrays on validate & publish', async () => {
  const payload = {
    title: '标签格式归一化测试',
    tags: '#GPT #AI时代, 自我反思',
    bili_tags: '#专栏； #GPT  效率工具',
    xhs_tags: '#小红书，#AI时代; 自我反思, #AI时代',
    body: '测试多分隔符标签归一化。',
    platforms: ['bilibili', 'xiaohongshu'],
    images: [{ name: 'cover.png', type: 'image/png', data: samplePngDataUrl }]
  };

  const valRes = await fetch(`${uiInstance.url}/api/validate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Session-Token': uiInstance.token
    },
    body: JSON.stringify(payload)
  });
  assert.equal(valRes.status, 200);
  const valJson = await valRes.json();
  assert.equal(valJson.ok, true);
  assert.deepEqual(valJson.resolved.bili.tags, ['专栏', 'GPT', '效率工具']);
  assert.deepEqual(valJson.resolved.xhs.tags, ['小红书', 'AI时代', '自我反思']);

  const valSharedRes = await fetch(`${uiInstance.url}/api/validate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Session-Token': uiInstance.token
    },
    body: JSON.stringify({
      title: '共享标签测试',
      tags: '#GPT #AI时代, 自我反思',
      body: '共享标签测试正文。',
      platforms: ['bilibili', 'xiaohongshu'],
      images: [{ name: 'cover.png', type: 'image/png', data: samplePngDataUrl }]
    })
  });
  assert.equal(valSharedRes.status, 200);
  const valSharedJson = await valSharedRes.json();
  assert.equal(valSharedJson.ok, true);
  assert.deepEqual(valSharedJson.resolved.bili.tags, ['GPT', 'AI时代', '自我反思']);
  assert.deepEqual(valSharedJson.resolved.xhs.tags, ['GPT', 'AI时代', '自我反思']);

  const pubRes = await fetch(`${uiInstance.url}/api/publish`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Session-Token': uiInstance.token
    },
    body: JSON.stringify({
      title: '发布标签测试',
      tags: '#GPT #AI时代, 自我反思',
      body: '发布标签测试正文。',
      platforms: ['bilibili', 'xiaohongshu'],
      images: [{ name: 'cover.png', type: 'image/png', data: samplePngDataUrl }]
    })
  });
  assert.equal(pubRes.status, 200);
  assert.deepEqual(publishCalls.at(-1).args.resolvedPost.bili.tags, ['GPT', 'AI时代', '自我反思']);
  assert.deepEqual(publishCalls.at(-1).args.resolvedPost.xhs.tags, ['GPT', 'AI时代', '自我反思']);
  assert.deepEqual(await fs.readdir(uiTmpDir), []);
});

test('CLI executeCli forwards --chrome-path across login, check, and publish commands', async () => {
  const customChrome = path.join(os.tmpdir(), 'custom-browser', 'chrome.exe');

  let loginArgs = null;
  const loginCode = await executeCli(['login', '--chrome-path', customChrome, '--json'], {
    writeOut: () => {},
    writeErr: () => {},
    connectFn: async (args) => {
      loginArgs = args;
      return {
        mode: 'profile',
        cdpUrl: 'http://127.0.0.1:9333',
        context: {
          newPage: async () => ({
            goto: async () => {},
            url: () => 'https://example.test'
          })
        },
        disconnect: async () => {}
      };
    }
  });
  assert.equal(loginCode, 0);
  assert.equal(loginArgs.chromePath, customChrome);

  let checkArgs = null;
  const checkCode = await executeCli(['check', '--chrome-path', customChrome, '--json'], {
    writeOut: () => {},
    writeErr: () => {},
    checkLoginFn: async (args) => {
      checkArgs = args;
      return {
        bilibili: { loggedIn: true, url: 'https://member.bilibili.com' },
        xiaohongshu: { loggedIn: true, url: 'https://creator.xiaohongshu.com' }
      };
    }
  });
  assert.equal(checkCode, 0);
  assert.equal(checkArgs.chromePath, customChrome);

  let publishArgs = null;
  const publishCode = await executeCli(['publish', SAMPLE_POST, '--chrome-path', customChrome, '--json'], {
    writeOut: () => {},
    writeErr: () => {},
    runPublishFn: async (args) => {
      publishArgs = args;
      return {
        ok: true,
        mode: args.mode,
        results: [
          { platform: 'bilibili', status: 'PREFILLED', title: 't', imageCount: 1, durationMs: 5, message: 'ok', url: '', debugScreenshot: null },
          { platform: 'xiaohongshu', status: 'PREFILLED', title: 't', imageCount: 1, durationMs: 5, message: 'ok', url: '', debugScreenshot: null }
        ],
        totalDurationMs: 10
      };
    }
  });
  assert.equal(publishCode, 0);
  assert.equal(publishArgs.chromePath, customChrome);
});
