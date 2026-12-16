import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import {
  findSystemChromeExecutable,
  isCdpEndpointAlive,
  connectOrLaunchBrowser
} from '../src/core/browser.mjs';

async function getUnusedPort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function createFakeBrowser() {
  let closeCalls = 0;
  const fakeContext = { pages: () => [] };
  const fakeBrowser = {
    contexts: () => [fakeContext],
    newContext: async () => fakeContext,
    close: async () => {
      closeCalls += 1;
    }
  };
  return {
    fakeBrowser,
    fakeContext,
    getCloseCalls: () => closeCalls
  };
}

test('findSystemChromeExecutable honors overridePath and finds system Chrome on Windows', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-xhs-chrome-override-'));
  try {
    const fakeExe = path.join(tmpDir, 'custom-chrome.exe');
    await fs.writeFile(fakeExe, 'stub', 'utf8');

    assert.equal(findSystemChromeExecutable(fakeExe), path.resolve(fakeExe));
    assert.equal(findSystemChromeExecutable(path.join(tmpDir, 'missing-chrome.exe')), null);

    if (process.platform === 'win32') {
      const detected = findSystemChromeExecutable();
      assert.ok(detected && typeof detected === 'string', 'Expected system Chrome/Edge executable on Windows host');
      const stat = await fs.stat(detected);
      assert.equal(stat.isFile(), true);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('isCdpEndpointAlive returns false for closed port and true for valid /json/version mock server', async () => {
  const closedPort = await getUnusedPort();
  const closedAlive = await isCdpEndpointAlive(`http://127.0.0.1:${closedPort}`, 500);
  assert.equal(closedAlive, false);

  const server = http.createServer((req, res) => {
    if (req.url === '/json/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:9999/devtools/browser/mock' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    const alive = await isCdpEndpointAlive(`http://127.0.0.1:${port}`, 1000);
    assert.equal(alive, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('connectOrLaunchBrowser recovers from stale sessionFile, spawns Chrome detached, and persists updated session', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-xhs-stale-'));
  const profileDir = path.join(tmpDir, '.profiles', 'chrome');
  const sessionFile = path.join(tmpDir, '.profiles', 'chrome-session.json');
  const fakeExe = path.join(tmpDir, 'chrome.exe');

  try {
    await fs.mkdir(path.dirname(sessionFile), { recursive: true });
    await fs.writeFile(fakeExe, 'stub', 'utf8');
    const stalePort = await getUnusedPort();
    await fs.writeFile(
      sessionFile,
      JSON.stringify({ cdpUrl: `http://127.0.0.1:${stalePort}`, port: stalePort }, null, 2),
      'utf8'
    );

    const freeDefaultPort = await getUnusedPort();
    const spawnCalls = [];
    let unrefCalled = false;
    let killCalled = false;
    let spawnedAlive = false;
    const { fakeBrowser, fakeContext, getCloseCalls } = createFakeBrowser();
    const connectCalls = [];

    const session = await connectOrLaunchBrowser({
      profileDir,
      sessionFile,
      chromePath: fakeExe,
      defaultPort: freeDefaultPort,
      _deps: {
        isCdpEndpointAlive: async (url) => {
          if (url === `http://127.0.0.1:${stalePort}`) return false;
          return spawnedAlive;
        },
        spawn: (exe, args, opts) => {
          spawnCalls.push({ exe, args, opts });
          spawnedAlive = true;
          return {
            pid: 42424,
            on: () => {},
            unref: () => {
              unrefCalled = true;
            },
            kill: () => {
              killCalled = true;
            }
          };
        },
        connectOverCDP: async (url) => {
          connectCalls.push(url);
          return fakeBrowser;
        },
        sleep: async () => {}
      }
    });

    assert.equal(session.mode, 'profile');
    assert.equal(session.spawned, true);
    assert.equal(session.browser, fakeBrowser);
    assert.equal(session.context, fakeContext);
    assert.equal(session.cdpUrl, `http://127.0.0.1:${freeDefaultPort}`);

    assert.equal(spawnCalls.length, 1);
    const call = spawnCalls[0];
    assert.equal(call.exe, path.resolve(fakeExe));
    assert.equal(call.opts.detached, true);
    assert.equal(call.opts.stdio, 'ignore');
    assert.ok(call.args.includes(`--user-data-dir=${path.resolve(profileDir)}`));
    assert.ok(call.args.includes(`--remote-debugging-port=${freeDefaultPort}`));
    assert.equal(unrefCalled, true);

    assert.deepEqual(connectCalls, [`http://127.0.0.1:${freeDefaultPort}`]);

    const saved = JSON.parse(await fs.readFile(sessionFile, 'utf8'));
    assert.equal(saved.cdpUrl, `http://127.0.0.1:${freeDefaultPort}`);
    assert.equal(saved.port, freeDefaultPort);
    assert.equal(saved.pid, 42424);

    await session.disconnect();
    assert.equal(getCloseCalls(), 1);
    assert.equal(killCalled, false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('connectOrLaunchBrowser reuses live sessionFile endpoint without spawning Chrome', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-xhs-reuse-'));
  const profileDir = path.join(tmpDir, '.profiles', 'chrome');
  const sessionFile = path.join(tmpDir, '.profiles', 'chrome-session.json');

  try {
    await fs.mkdir(path.dirname(sessionFile), { recursive: true });
    const liveCdpUrl = 'http://127.0.0.1:9444';
    await fs.writeFile(
      sessionFile,
      JSON.stringify({ cdpUrl: liveCdpUrl, port: 9444, profileDir: path.resolve(profileDir) }, null, 2),
      'utf8'
    );

    let spawnCount = 0;
    const { fakeBrowser, fakeContext } = createFakeBrowser();
    const connectCalls = [];

    const session = await connectOrLaunchBrowser({
      profileDir,
      sessionFile,
      _deps: {
        isCdpEndpointAlive: async (url) => url === liveCdpUrl,
        spawn: () => {
          spawnCount += 1;
          throw new Error('spawn should not be called when session is alive');
        },
        connectOverCDP: async (url) => {
          connectCalls.push(url);
          return fakeBrowser;
        }
      }
    });

    assert.equal(spawnCount, 0);
    assert.equal(session.spawned, false);
    assert.equal(session.mode, 'profile');
    assert.equal(session.cdpUrl, liveCdpUrl);
    assert.equal(session.browser, fakeBrowser);
    assert.equal(session.context, fakeContext);
    assert.deepEqual(connectCalls, [liveCdpUrl]);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('connectOrLaunchBrowser in explicit cdp mode never spawns and gives actionable error when unreachable', async () => {
  const { fakeBrowser, fakeContext } = createFakeBrowser();
  let spawnCount = 0;
  const connectCalls = [];

  const connected = await connectOrLaunchBrowser({
    cdpUrl: 'http://127.0.0.1:9222/',
    _deps: {
      isCdpEndpointAlive: async (url) => url === 'http://127.0.0.1:9222',
      spawn: () => {
        spawnCount += 1;
        throw new Error('spawn must never be called in cdp mode');
      },
      connectOverCDP: async (url) => {
        connectCalls.push(url);
        return fakeBrowser;
      }
    }
  });

  assert.equal(spawnCount, 0);
  assert.equal(connected.mode, 'cdp');
  assert.equal(connected.spawned, false);
  assert.equal(connected.cdpUrl, 'http://127.0.0.1:9222');
  assert.equal(connected.browser, fakeBrowser);
  assert.equal(connected.context, fakeContext);
  assert.deepEqual(connectCalls, ['http://127.0.0.1:9222']);

  await assert.rejects(
    () =>
      connectOrLaunchBrowser({
        cdpUrl: 'http://127.0.0.1:9222',
        _deps: {
          isCdpEndpointAlive: async () => false,
          spawn: () => {
            spawnCount += 1;
            throw new Error('spawn must never be called in cdp mode');
          }
        }
      }),
    (err) => {
      assert.match(err.message, /scripts\/launch-chrome-debug\.ps1/);
      assert.match(err.message, /9222/);
      return true;
    }
  );
  assert.equal(spawnCount, 0);
});

test('connectOrLaunchBrowser falls back to a free TCP port when defaultPort is busy', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-xhs-busyport-'));
  const profileDir = path.join(tmpDir, '.profiles', 'chrome');
  const sessionFile = path.join(tmpDir, '.profiles', 'chrome-session.json');
  const fakeExe = path.join(tmpDir, 'chrome.exe');
  await fs.writeFile(fakeExe, 'stub', 'utf8');

  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const busyPort = blocker.address().port;

  try {
    const { fakeBrowser } = createFakeBrowser();
    const spawnCalls = [];
    const session = await connectOrLaunchBrowser({
      profileDir,
      sessionFile,
      chromePath: fakeExe,
      defaultPort: busyPort,
      _deps: {
        isCdpEndpointAlive: async () => true,
        spawn: (exe, args, opts) => {
          spawnCalls.push({ exe, args, opts });
          return { pid: 55555, on: () => {}, unref: () => {} };
        },
        connectOverCDP: async () => fakeBrowser,
        sleep: async () => {}
      }
    });

    assert.equal(session.spawned, true);
    assert.notEqual(session.cdpUrl, `http://127.0.0.1:${busyPort}`);
    const match = session.cdpUrl.match(/^http:\/\/127\.0\.0\.1:(\d+)$/);
    assert.ok(match && Number(match[1]) > 0);
    assert.ok(spawnCalls[0].args.includes(`--remote-debugging-port=${match[1]}`));
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('isCdpEndpointAlive handles ws:// URLs and rejects HTTP errors, invalid JSON, and missing webSocketDebuggerUrl', async () => {
  let mode = 'valid';
  const server = http.createServer((req, res) => {
    if (req.url !== '/json/version') {
      res.writeHead(404);
      res.end();
      return;
    }
    if (mode === '404') {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    if (mode === '500') {
      res.writeHead(500);
      res.end('Internal Server Error');
      return;
    }
    if (mode === 'invalid-json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{not-valid-json');
      return;
    }
    if (mode === 'missing-ws') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Browser: 'Chrome/135.0.0.0' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:9999/devtools/browser/mock' }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();

    mode = 'valid';
    assert.equal(await isCdpEndpointAlive(`ws://127.0.0.1:${port}/devtools/browser/mock`, 1000), true);

    for (const failingMode of ['404', '500', 'invalid-json', 'missing-ws']) {
      mode = failingMode;
      assert.equal(
        await isCdpEndpointAlive(`http://127.0.0.1:${port}`, 1000),
        false,
        `Expected false for mode=${failingMode}`
      );
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('connectOrLaunchBrowser ignores live session when profileDir mismatches and launches a new Chrome', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-xhs-profile-mismatch-'));
  const existingProfileDir = path.join(tmpDir, '.profiles', 'chrome-alpha');
  const requestedProfileDir = path.join(tmpDir, '.profiles', 'chrome-beta');
  const sessionFile = path.join(tmpDir, '.profiles', 'chrome-session.json');
  const fakeExe = path.join(tmpDir, 'chrome.exe');

  try {
    await fs.mkdir(path.dirname(sessionFile), { recursive: true });
    await fs.writeFile(fakeExe, 'stub', 'utf8');
    const oldLiveUrl = 'http://127.0.0.1:9444';
    await fs.writeFile(
      sessionFile,
      JSON.stringify({ cdpUrl: oldLiveUrl, port: 9444, profileDir: existingProfileDir }, null, 2),
      'utf8'
    );

    const freePort = await getUnusedPort();
    const { fakeBrowser } = createFakeBrowser();
    let spawnCount = 0;
    const child = new EventEmitter();
    child.pid = 77777;
    child.unref = () => {};

    const session = await connectOrLaunchBrowser({
      profileDir: requestedProfileDir,
      sessionFile,
      chromePath: fakeExe,
      defaultPort: freePort,
      _deps: {
        isCdpEndpointAlive: async () => true,
        spawn: () => {
          spawnCount += 1;
          return child;
        },
        connectOverCDP: async () => fakeBrowser,
        sleep: async () => {}
      }
    });

    assert.equal(spawnCount, 1);
    assert.equal(session.spawned, true);
    assert.equal(session.cdpUrl, `http://127.0.0.1:${freePort}`);
    assert.equal(child.listenerCount('exit'), 0);

    const saved = JSON.parse(await fs.readFile(sessionFile, 'utf8'));
    assert.equal(saved.profileDir, path.resolve(requestedProfileDir));
    assert.equal(saved.cdpUrl, `http://127.0.0.1:${freePort}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('connectOrLaunchBrowser fast-fails on early child exit or spawn error and times out cleanly when CDP never responds', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-xhs-failfast-'));
  const profileDir = path.join(tmpDir, '.profiles', 'chrome');
  const sessionFile = path.join(tmpDir, '.profiles', 'chrome-session.json');
  const fakeExe = path.join(tmpDir, 'chrome.exe');
  await fs.writeFile(fakeExe, 'stub', 'utf8');

  try {
    // 1. Early child exit before CDP becomes ready should abort well before pollTimeoutMs.
    {
      const freePort = await getUnusedPort();
      const child = new EventEmitter();
      child.pid = 88881;
      child.unref = () => {};

      const start = Date.now();
      await assert.rejects(
        () =>
          connectOrLaunchBrowser({
            profileDir,
            sessionFile,
            chromePath: fakeExe,
            defaultPort: freePort,
            _deps: {
              pollTimeoutMs: 5000,
              pollIntervalMs: 250,
              isCdpEndpointAlive: async () => false,
              spawn: () => {
                setTimeout(() => child.emit('exit', 0, null), 15);
                return child;
              },
              connectOverCDP: async () => {
                throw new Error('should not connect');
              }
            }
          }),
        (err) => {
          assert.match(err.message, /exited prematurely/i);
          assert.match(err.message, /code=0/);
          return true;
        }
      );
      const elapsedMs = Date.now() - start;
      assert.ok(elapsedMs < 1000, `Expected fast fail on early exit, took ${elapsedMs}ms`);
      assert.equal(child.listenerCount('exit'), 0);
    }

    // 2. Spawn error event should abort fast and propagate error.
    {
      const freePort = await getUnusedPort();
      const child = new EventEmitter();
      child.pid = undefined;
      child.unref = () => {};

      const start = Date.now();
      await assert.rejects(
        () =>
          connectOrLaunchBrowser({
            profileDir,
            sessionFile,
            chromePath: fakeExe,
            defaultPort: freePort,
            _deps: {
              pollTimeoutMs: 5000,
              pollIntervalMs: 250,
              isCdpEndpointAlive: async () => false,
              spawn: () => {
                setTimeout(() => child.emit('error', new Error('spawn ENOENT')), 15);
                return child;
              },
              connectOverCDP: async () => {
                throw new Error('should not connect');
              }
            }
          }),
        /spawn ENOENT/
      );
      const elapsedMs = Date.now() - start;
      assert.ok(elapsedMs < 1000, `Expected fast fail on spawn error, took ${elapsedMs}ms`);
      assert.equal(child.listenerCount('exit'), 0);
    }

    // 3. Timeout failure when CDP stays unreachable and child does not exit.
    {
      const freePort = await getUnusedPort();
      const child = new EventEmitter();
      child.pid = 88882;
      child.unref = () => {};

      await assert.rejects(
        () =>
          connectOrLaunchBrowser({
            profileDir,
            sessionFile,
            chromePath: fakeExe,
            defaultPort: freePort,
            _deps: {
              pollTimeoutMs: 60,
              pollIntervalMs: 15,
              isCdpEndpointAlive: async () => false,
              spawn: () => child,
              connectOverCDP: async () => {
                throw new Error('should not connect');
              }
            }
          }),
        /Timed out after 60ms waiting for Chrome CDP endpoint/
      );
      assert.equal(child.listenerCount('exit'), 0);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
