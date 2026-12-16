import path from 'node:path';
import { connectOrLaunchBrowser } from './browser.mjs';
import { BILIBILI_EDIT_URL, checkBilibiliLogin, publishToBilibili } from '../adapters/bilibili.mjs';
import { XHS_PUBLISH_URL, checkXiaohongshuLogin, publishToXiaohongshu } from '../adapters/xiaohongshu.mjs';
import { DEFAULT_TIMEOUT_MS, buildReceipt } from '../adapters/common.mjs';

const DEFAULT_ADAPTERS = {
  bilibili: publishToBilibili,
  xiaohongshu: publishToXiaohongshu
};

const DEFAULT_LOGIN_PROBES = {
  bilibili: checkBilibiliLogin,
  xiaohongshu: checkXiaohongshuLogin
};

const DEFAULT_BASE_URLS = {
  bilibili: BILIBILI_EDIT_URL,
  xiaohongshu: XHS_PUBLISH_URL
};

function getPlatformTitleAndCount(resolvedPost, platform) {
  if (platform === 'bilibili') {
    return {
      title: String(resolvedPost?.bili?.title ?? resolvedPost?.title ?? ''),
      imageCount: Array.isArray(resolvedPost?.bili?.images) ? resolvedPost.bili.images.length : 0
    };
  }
  if (platform === 'xiaohongshu') {
    return {
      title: String(resolvedPost?.xhs?.title ?? resolvedPost?.title ?? ''),
      imageCount: Array.isArray(resolvedPost?.xhs?.images) ? resolvedPost.xhs.images.length : 0
    };
  }
  return { title: '', imageCount: 0 };
}

/**
 * Probe login state across requested platforms using the active browser context (or launching/attaching one).
 */
export async function checkPlatformLogin({
  context,
  platforms = ['bilibili', 'xiaohongshu'],
  baseUrls = {},
  timeoutMs = 15000,
  cdpUrl,
  profileDir,
  chromePath,
  _connectFn
} = {}) {
  let activeContext = context;
  let disconnectFn = null;

  if (!activeContext) {
    const connect = _connectFn ?? connectOrLaunchBrowser;
    const session = await connect({ cdpUrl, profileDir, chromePath });
    activeContext = session.context;
    disconnectFn = session.disconnect;
  }

  const statuses = {};
  try {
    for (const platform of platforms) {
      const probe = DEFAULT_LOGIN_PROBES[platform];
      if (!probe) {
        throw new Error(`Unsupported platform "${platform}" in checkPlatformLogin.`);
      }
      const baseUrl = baseUrls?.[platform] ?? DEFAULT_BASE_URLS[platform];
      statuses[platform] = await probe({ context: activeContext, baseUrl, timeoutMs });
    }
    return statuses;
  } finally {
    if (typeof disconnectFn === 'function') {
      await disconnectFn().catch(() => {});
    }
  }
}

/**
 * Orchestrate multi-platform prefill or publish execution with partial-failure isolation and tab hygiene.
 */
export async function runPublish({
  resolvedPost,
  mode = 'prefill',
  cdpUrl,
  profileDir,
  chromePath,
  keepOpen = false,
  debugDir,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  adapters = {},
  baseUrls = {},
  _connectFn
} = {}) {
  if (mode !== 'prefill' && mode !== 'publish') {
    throw new Error(`Invalid publish mode "${mode}". Expected "prefill" or "publish".`);
  }
  if (!resolvedPost || !Array.isArray(resolvedPost.platforms) || resolvedPost.platforms.length === 0) {
    throw new TypeError('resolvedPost with a non-empty platforms array is required.');
  }

  const startedAt = Date.now();
  const effectiveDebugDir = debugDir === undefined ? path.resolve(process.cwd(), 'debug') : debugDir;
  const connect = _connectFn ?? connectOrLaunchBrowser;
  const session = await connect({ cdpUrl, profileDir, chromePath });
  const results = [];

  try {
    const context = session.context;
    if (!context) {
      throw new Error('Browser session did not provide a valid Playwright BrowserContext.');
    }

    for (const platform of resolvedPost.platforms) {
      const adapter = adapters?.[platform] ?? DEFAULT_ADAPTERS[platform];
      const baseUrl = baseUrls?.[platform] ?? DEFAULT_BASE_URLS[platform];

      if (!adapter) {
        results.push(
          buildReceipt({
            platform,
            status: 'FAILED',
            startedAt: Date.now(),
            message: `Unsupported platform "${platform}".`,
            url: ''
          })
        );
        continue;
      }

      const pagesBefore = new Set(context.pages());
      const platformStartedAt = Date.now();
      let receipt;

      try {
        receipt = await adapter({
          context,
          post: resolvedPost,
          mode,
          timeoutMs,
          debugDir: effectiveDebugDir,
          baseUrl
        });
      } catch (err) {
        const meta = getPlatformTitleAndCount(resolvedPost, platform);
        receipt = buildReceipt({
          platform,
          status: 'FAILED',
          title: meta.title,
          imageCount: meta.imageCount,
          startedAt: platformStartedAt,
          message: err instanceof Error ? err.message : String(err),
          url: baseUrl
        });
      }

      results.push(receipt);

      const newPages = context.pages().filter((page) => !pagesBefore.has(page));
      if (mode === 'publish' && receipt?.status === 'PUBLISHED' && !keepOpen) {
        for (const page of newPages) {
          if (!page.isClosed()) {
            await page.close().catch(() => {});
          }
        }
      }
    }

    const expectedStatus = mode === 'publish' ? 'PUBLISHED' : 'PREFILLED';
    const ok = results.length > 0 && results.every((r) => r?.status === expectedStatus);

    return {
      ok,
      mode,
      results,
      totalDurationMs: Math.max(0, Date.now() - startedAt)
    };
  } finally {
    if (typeof session?.disconnect === 'function') {
      await session.disconnect().catch(() => {});
    }
  }
}
