import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const DEFAULT_CDP_PORT = 9333;
const DEFAULT_POLL_TIMEOUT_MS = 15000;
const DEFAULT_POLL_INTERVAL_MS = 250;

function isExistingFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function uniqueStrings(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!item || typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Locate an installed Chrome (or Edge fallback on Windows) executable across platforms.
 * Honors explicit `overridePath` when provided.
 */
export function findSystemChromeExecutable(overridePath) {
  if (typeof overridePath === 'string' && overridePath.trim().length > 0) {
    const resolved = path.resolve(overridePath.trim());
    return isExistingFile(resolved) ? resolved : null;
  }

  const candidates = [];
  if (process.platform === 'win32') {
    const roots = uniqueStrings([
      process.env.PROGRAMFILES,
      process.env['PROGRAMFILES(X86)'],
      process.env.LOCALAPPDATA,
      'C:\\Program Files',
      'C:\\Program Files (x86)'
    ]);
    for (const root of roots) {
      candidates.push(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
    for (const root of roots) {
      candidates.push(path.join(root, 'Chromium', 'Application', 'chrome.exe'));
    }
    for (const root of roots) {
      candidates.push(path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      path.join(os.homedir(), 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
      '/usr/bin/microsoft-edge'
    );
  }

  for (const candidate of candidates) {
    if (isExistingFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function normalizeCdpUrl(cdpUrl) {
  if (typeof cdpUrl !== 'string') return '';
  return cdpUrl.trim().replace(/\/+$/, '');
}

function buildVersionUrl(cdpUrl) {
  const normalized = normalizeCdpUrl(cdpUrl);
  if (!normalized) return null;
  try {
    const parsed = new URL(normalized);
    let protocol = parsed.protocol;
    if (protocol === 'ws:') protocol = 'http:';
    if (protocol === 'wss:') protocol = 'https:';
    if (protocol !== 'http:' && protocol !== 'https:') return null;
    return `${protocol}//${parsed.host}/json/version`;
  } catch {
    return null;
  }
}

/**
 * Probe a Chrome DevTools Protocol `/json/version` endpoint and verify it exposes a debugger WebSocket URL.
 */
export async function isCdpEndpointAlive(cdpUrl, timeoutMs = 1500) {
  const versionUrl = buildVersionUrl(cdpUrl);
  if (!versionUrl) return false;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const res = await fetch(versionUrl, { signal: controller.signal });
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data && typeof data.webSocketDebuggerUrl === 'string' && data.webSocketDebuggerUrl.trim().length > 0);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function tryBindPort(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : 0;
      server.close((err) => {
        if (err) {
          reject(err);
        } else {
          resolve(boundPort);
        }
      });
    });
  });
}

async function pickAvailablePort(preferredPort = DEFAULT_CDP_PORT) {
  if (Number.isInteger(preferredPort) && preferredPort > 0) {
    try {
      return await tryBindPort(preferredPort);
    } catch {
      // Preferred port is occupied; fall through to OS-assigned free port.
    }
  }
  return await tryBindPort(0);
}

function normalizePathForCompare(targetPath) {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function readSessionFile(sessionFilePath) {
  try {
    const raw = await fs.promises.readFile(sessionFilePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

async function waitForCdpReady({
  cdpUrl,
  checkAlive,
  sleep,
  timeoutMs,
  intervalMs,
  getEarlyFailure,
  waitForEarlyFailure
}) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const earlyFailure = getEarlyFailure();
    if (earlyFailure) {
      if (await checkAlive(cdpUrl)) {
        return;
      }
      throw earlyFailure;
    }

    if (await checkAlive(cdpUrl)) {
      return;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for Chrome CDP endpoint at ${cdpUrl}.`);
    }

    await Promise.race([
      sleep(Math.min(intervalMs, remaining)),
      waitForEarlyFailure()
    ]);
  }
}

async function attachOverCdp({ cdpUrl, mode, spawned, connectOverCDP }) {
  const browser = await connectOverCDP(cdpUrl);
  const context = browser.contexts()[0] ?? (await browser.newContext());
  return {
    browser,
    context,
    cdpUrl,
    mode,
    spawned,
    disconnect: async () => {
      // For CDP-connected browsers, browser.close() closes only the Playwright CDP client
      // connection and keeps the detached Chrome process running.
      await browser.close();
    }
  };
}

/**
 * Connect to an explicit CDP browser, reuse an active persistent Chrome session,
 * or spawn a new detached persistent system Chrome process and persist its session metadata.
 */
export async function connectOrLaunchBrowser(options = {}) {
  const {
    cdpUrl,
    profileDir = path.resolve(process.cwd(), '.profiles', 'chrome'),
    sessionFile,
    chromePath,
    defaultPort = DEFAULT_CDP_PORT,
    headless = false,
    _deps = {}
  } = options;

  const spawnFn = _deps.spawn ?? spawn;
  const connectOverCDP = _deps.connectOverCDP ?? ((url) => chromium.connectOverCDP(url));
  const checkAlive = _deps.isCdpEndpointAlive ?? isCdpEndpointAlive;
  const findChrome = _deps.findChrome ?? findSystemChromeExecutable;
  const pickPort = _deps.pickPort ?? pickAvailablePort;
  const pollTimeoutMs = _deps.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
  const pollIntervalMs = _deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const sleep =
    _deps.sleep ??
    ((ms) =>
      new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        timer.unref?.();
      }));

  if (typeof cdpUrl === 'string' && cdpUrl.trim().length > 0) {
    const targetUrl = normalizeCdpUrl(cdpUrl);
    const alive = await checkAlive(targetUrl);
    if (!alive) {
      throw new Error(
        `Cannot connect to CDP endpoint at ${targetUrl}. Launch Chrome with remote debugging enabled (e.g. run scripts/launch-chrome-debug.ps1) and retry.`
      );
    }
    return await attachOverCdp({ cdpUrl: targetUrl, mode: 'cdp', spawned: false, connectOverCDP });
  }

  const resolvedProfileDir = path.resolve(profileDir);
  const resolvedSessionFile = sessionFile
    ? path.resolve(sessionFile)
    : path.join(path.dirname(resolvedProfileDir), 'chrome-session.json');

  const existingSession = await readSessionFile(resolvedSessionFile);
  const sessionProfileMatches =
    typeof existingSession?.profileDir === 'string' &&
    existingSession.profileDir.trim().length > 0 &&
    normalizePathForCompare(existingSession.profileDir) === normalizePathForCompare(resolvedProfileDir);

  if (sessionProfileMatches && typeof existingSession.cdpUrl === 'string') {
    const existingUrl = normalizeCdpUrl(existingSession.cdpUrl);
    if (existingUrl && (await checkAlive(existingUrl))) {
      return await attachOverCdp({ cdpUrl: existingUrl, mode: 'profile', spawned: false, connectOverCDP });
    }
  }

  const executablePath = findChrome(chromePath);
  if (!executablePath) {
    throw new Error(
      'Unable to locate a system Chrome or Edge executable. Install Google Chrome or provide --chrome-path.'
    );
  }

  const port = await pickPort(defaultPort);
  const launchedCdpUrl = `http://127.0.0.1:${port}`;

  await fs.promises.mkdir(resolvedProfileDir, { recursive: true });
  await fs.promises.mkdir(path.dirname(resolvedSessionFile), { recursive: true });

  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${resolvedProfileDir}`,
    '--no-first-run',
    '--no-default-browser-check'
  ];
  if (headless) {
    args.push('--headless=new');
  }

  let earlyFailure = null;
  let earlySettled = false;
  let resolveEarly;
  const earlyPromise = new Promise((resolve) => {
    resolveEarly = () => {
      if (!earlySettled) {
        earlySettled = true;
        resolve();
      }
    };
  });

  const onError = (err) => {
    if (!earlyFailure) {
      earlyFailure = err instanceof Error ? err : new Error(String(err));
    }
    resolveEarly();
  };

  const onExit = (code, signal) => {
    if (!earlyFailure) {
      earlyFailure = new Error(
        `Chrome process exited prematurely before CDP endpoint ${launchedCdpUrl} became ready (code=${code ?? 'null'}, signal=${signal ?? 'null'}). Ensure no conflicting Chrome instance is locking "${resolvedProfileDir}".`
      );
    }
    resolveEarly();
  };

  const child = spawnFn(executablePath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: Boolean(headless)
  });
  if (typeof child?.on === 'function') {
    child.on('error', onError);
  }
  if (typeof child?.once === 'function') {
    child.once('exit', onExit);
  } else if (typeof child?.on === 'function') {
    child.on('exit', onExit);
  }
  if (typeof child?.unref === 'function') {
    child.unref();
  }

  try {
    await waitForCdpReady({
      cdpUrl: launchedCdpUrl,
      checkAlive,
      sleep,
      timeoutMs: pollTimeoutMs,
      intervalMs: pollIntervalMs,
      getEarlyFailure: () => earlyFailure,
      waitForEarlyFailure: () => earlyPromise
    });
  } finally {
    if (typeof child?.off === 'function') {
      child.off('exit', onExit);
    } else if (typeof child?.removeListener === 'function') {
      child.removeListener('exit', onExit);
    }
  }

  const sessionPayload = {
    cdpUrl: launchedCdpUrl,
    port,
    pid: child?.pid ?? null,
    profileDir: resolvedProfileDir,
    executablePath,
    updatedAt: new Date().toISOString()
  };
  await fs.promises.writeFile(resolvedSessionFile, `${JSON.stringify(sessionPayload, null, 2)}\n`, 'utf8');

  return await attachOverCdp({ cdpUrl: launchedCdpUrl, mode: 'profile', spawned: true, connectOverCDP });
}
