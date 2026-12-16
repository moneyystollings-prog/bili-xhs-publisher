import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

import { findSystemChromeExecutable } from '../src/core/browser.mjs';
import { parsePostFile } from '../src/core/post-parser.mjs';
import { validatePost } from '../src/core/validator.mjs';
import { publishToBilibili } from '../src/adapters/bilibili.mjs';
import { publishToXiaohongshu } from '../src/adapters/xiaohongshu.mjs';
import { runPublish, checkPlatformLogin } from '../src/core/runner.mjs';
import { startMockSitesServer } from './fixtures/mock-sites.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SAMPLE_POST = path.join(REPO_ROOT, 'examples', 'sample-post.md');

let mockServer;
let browser;
let sampleResolved;

before(async () => {
  mockServer = await startMockSitesServer();
  const executablePath = findSystemChromeExecutable();
  assert.ok(executablePath, 'System Chrome/Edge executable is required for headless E2E tests');
  browser = await chromium.launch({
    executablePath,
    headless: true
  });

  const parsed = await parsePostFile(SAMPLE_POST);
  const validation = validatePost(parsed);
  assert.equal(validation.ok, true, `Sample post should validate: ${validation.errors.join('; ')}`);
  sampleResolved = validation.resolved;
});

beforeEach(() => {
  mockServer.resetState();
});

after(async () => {
  if (browser) {
    await browser.close();
  }
  if (mockServer) {
    await mockServer.close();
  }
});

async function withFreshContext(fn) {
  const context = await browser.newContext();
  try {
    return await fn(context);
  } finally {
    await context.close();
  }
}

test('E2E prefill mode fills Bilibili and Xiaohongshu DOM without clicking publish and keeps tabs open', async () => {
  const debugDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-xhs-prefill-debug-'));
  try {
    await withFreshContext(async (context) => {
      const result = await runPublish({
        resolvedPost: sampleResolved,
        mode: 'prefill',
        debugDir,
        timeoutMs: 10000,
        baseUrls: {
          bilibili: mockServer.biliUrl,
          xiaohongshu: mockServer.xhsUrl
        },
        _connectFn: async () => ({
          context,
          disconnect: async () => {}
        })
      });

      assert.equal(result.ok, true);
      assert.equal(result.mode, 'prefill');
      assert.equal(result.results.length, 2);
      assert.ok(result.totalDurationMs >= 0);

      const [biliReceipt, xhsReceipt] = result.results;
      assert.equal(biliReceipt.platform, 'bilibili');
      assert.equal(biliReceipt.status, 'PREFILLED');
      assert.equal(biliReceipt.title, sampleResolved.bili.title);
      assert.equal(biliReceipt.imageCount, sampleResolved.bili.images.length);
      assert.equal(biliReceipt.debugScreenshot, null);

      assert.equal(xhsReceipt.platform, 'xiaohongshu');
      assert.equal(xhsReceipt.status, 'PREFILLED');
      assert.equal(xhsReceipt.title, sampleResolved.xhs.title);
      assert.equal(xhsReceipt.imageCount, sampleResolved.xhs.images.length);
      assert.equal(xhsReceipt.debugScreenshot, null);

      // Tabs MUST stay open in prefill mode for human review.
      const openPages = context.pages();
      assert.equal(openPages.length, 2);

      // Verify live DOM inside Bilibili iframe.
      const biliPage = openPages.find((p) => p.url().includes('/bili/new-edit'));
      assert.ok(biliPage, 'Expected Bilibili tab to remain open');
      const biliFrame = biliPage.frame({ url: /read-editor/ });
      assert.ok(biliFrame, 'Expected Bilibili read-editor iframe');
      const biliTitleVal = await biliFrame.getByPlaceholder('请输入标题（建议30字以内）').inputValue();
      assert.equal(biliTitleVal, sampleResolved.bili.title);
      const biliBodyText = await biliFrame.locator('[contenteditable="true"]').innerText();
      assert.match(biliBodyText, /为什么需要单源发布/);
      for (const tag of sampleResolved.bili.tags) {
        assert.ok(biliBodyText.includes(`#${tag}`), `Expected Bilibili body to include #${tag}`);
      }
      assert.equal(await biliFrame.locator('#bili-editor img').count(), sampleResolved.bili.images.length);

      // Verify live DOM on Xiaohongshu edit panel.
      const xhsPage = openPages.find((p) => p.url().includes('/xhs/publish'));
      assert.ok(xhsPage, 'Expected Xiaohongshu tab to remain open');
      const xhsTitleVal = await xhsPage.getByPlaceholder('填写标题会有更多赞哦').inputValue();
      assert.equal(xhsTitleVal, sampleResolved.xhs.title);
      const xhsBodyText = await xhsPage.locator('#xhs-body').innerText();
      assert.match(xhsBodyText, /为什么需要单源发布/);
      for (const tag of sampleResolved.xhs.tags) {
        assert.ok(xhsBodyText.includes(`#${tag}`), `Expected XHS body to include #${tag}`);
      }
      assert.equal(await xhsPage.locator('#xhs-image-list img').count(), sampleResolved.xhs.images.length);
      assert.equal(await xhsPage.locator('#xhs-tag-popup').isVisible(), false);
      assert.equal(await xhsPage.locator('#xhs-tooltip').isVisible(), false);
      assert.equal(await xhsPage.locator('#xhs-body').getAttribute('data-tag-popup-triggered'), 'true');

      // Hard anti-accidental-publish guarantee on mock server state.
      const serverState = mockServer.getState();
      assert.equal(serverState.bili.publishClicked, false);
      assert.equal(serverState.xhs.publishClicked, false);
      assert.equal(serverState.xhs.tabSwitchedToImage, true);
      assert.equal(serverState.xhs.tooltipDismissed, true);

      // No debug screenshots on PREFILLED.
      const debugEntries = await fs.readdir(debugDir);
      assert.equal(debugEntries.length, 0);
    });
  } finally {
    await fs.rm(debugDir, { recursive: true, force: true });
  }
});

test('E2E publish mode publishes to both platforms, supports Bilibili top & bottom imagePosition, and closes tabs unless keepOpen', async () => {
  await withFreshContext(async (context) => {
    const result = await runPublish({
      resolvedPost: sampleResolved,
      mode: 'publish',
      keepOpen: false,
      timeoutMs: 10000,
      baseUrls: {
        bilibili: mockServer.biliUrl,
        xiaohongshu: mockServer.xhsUrl
      },
      _connectFn: async () => ({
        context,
        disconnect: async () => {}
      })
    });

    assert.equal(result.ok, true);
    assert.equal(result.mode, 'publish');
    assert.equal(result.results.length, 2);
    assert.equal(result.results[0].status, 'PUBLISHED');
    assert.equal(result.results[1].status, 'PUBLISHED');
    assert.match(result.results[1].url, /published=true/);

    // Both newly created tabs should be closed when PUBLISHED and keepOpen=false.
    assert.equal(context.pages().length, 0);

    const serverState = mockServer.getState();
    assert.equal(serverState.bili.publishClicked, true);
    assert.equal(serverState.bili.lastTitle, sampleResolved.bili.title);
    assert.equal(serverState.bili.lastImageCount, sampleResolved.bili.images.length);
    assert.equal(serverState.bili.imagePositionOrder, 'text-before-images');
    assert.equal(serverState.xhs.publishClicked, true);
    assert.equal(serverState.xhs.lastTitle, sampleResolved.xhs.title);
    assert.equal(serverState.xhs.lastImageCount, sampleResolved.xhs.images.length);

    // Now test Bilibili imagePosition: 'top' with keepOpen: true.
    mockServer.resetState();
    const topPost = {
      ...sampleResolved,
      platforms: ['bilibili'],
      bili: {
        ...sampleResolved.bili,
        imagePosition: 'top'
      }
    };

    const topResult = await runPublish({
      resolvedPost: topPost,
      mode: 'publish',
      keepOpen: true,
      timeoutMs: 10000,
      baseUrls: { bilibili: mockServer.biliUrl },
      _connectFn: async () => ({
        context,
        disconnect: async () => {}
      })
    });

    assert.equal(topResult.ok, true);
    assert.equal(topResult.results[0].status, 'PUBLISHED');
    assert.equal(context.pages().length, 1, 'Expected tab to stay open when keepOpen=true');
    const topState = mockServer.getState();
    assert.equal(topState.bili.publishClicked, true);
    assert.equal(topState.bili.imagePositionOrder, 'images-before-text');
    assert.match(topState.bili.lastBodyText, /为什么需要单源发布/);
  });
});

test('E2E auth and captcha scenarios fail-fast with AUTH_REQUIRED and CAPTCHA_REQUIRED while keeping tabs open', async () => {
  await withFreshContext(async (context) => {
    const startMs = Date.now();
    const biliAuth = await publishToBilibili({
      context,
      post: sampleResolved,
      mode: 'publish',
      timeoutMs: 8000,
      baseUrl: `${mockServer.biliUrl}?scenario=auth`
    });
    assert.equal(biliAuth.status, 'AUTH_REQUIRED');
    assert.equal(biliAuth.debugScreenshot, null);
    assert.match(biliAuth.url, /\/bili\/passport-login/);

    const xhsAuth = await publishToXiaohongshu({
      context,
      post: sampleResolved,
      mode: 'publish',
      timeoutMs: 8000,
      baseUrl: `${mockServer.xhsUrl}?scenario=auth`
    });
    assert.equal(xhsAuth.status, 'AUTH_REQUIRED');
    assert.equal(xhsAuth.debugScreenshot, null);
    assert.match(xhsAuth.url, /\/xhs\/login/);

    const biliCaptcha = await publishToBilibili({
      context,
      post: sampleResolved,
      mode: 'publish',
      timeoutMs: 8000,
      baseUrl: `${mockServer.biliUrl}?scenario=captcha`
    });
    assert.equal(biliCaptcha.status, 'CAPTCHA_REQUIRED');
    assert.equal(biliCaptcha.debugScreenshot, null);

    const xhsCaptcha = await publishToXiaohongshu({
      context,
      post: sampleResolved,
      mode: 'publish',
      timeoutMs: 8000,
      baseUrl: `${mockServer.xhsUrl}?scenario=captcha`
    });
    assert.equal(xhsCaptcha.status, 'CAPTCHA_REQUIRED');
    assert.equal(xhsCaptcha.debugScreenshot, null);

    const elapsedMs = Date.now() - startMs;
    assert.ok(elapsedMs < 8000, `Expected auth/captcha fail-fast under 8000ms, took ${elapsedMs}ms`);
    assert.equal(context.pages().length, 4, 'All 4 auth/captcha tabs must stay open');
    const state = mockServer.getState();
    assert.equal(state.bili.publishClicked, false);
    assert.equal(state.xhs.publishClicked, false);
  });
});

test('E2E Bilibili fallback handles main-document editor (no iframe) and toolbar filechooser upload', async () => {
  await withFreshContext(async (context) => {
    const receipt = await publishToBilibili({
      context,
      post: sampleResolved,
      mode: 'publish',
      timeoutMs: 8000,
      baseUrl: `${mockServer.biliUrl}?scenario=no-iframe-filechooser`
    });

    assert.equal(receipt.platform, 'bilibili');
    assert.equal(receipt.status, 'PUBLISHED');
    assert.equal(receipt.debugScreenshot, null);

    const state = mockServer.getState();
    assert.equal(state.bili.publishClicked, true);
    assert.equal(state.bili.lastTitle, sampleResolved.bili.title);
    assert.equal(state.bili.lastImageCount, sampleResolved.bili.images.length);
    assert.equal(state.bili.imagePositionOrder, 'text-before-images');
  });
});

test('E2E partial failure isolation preserves Bilibili PUBLISHED receipt when Xiaohongshu returns AUTH_REQUIRED', async () => {
  await withFreshContext(async (context) => {
    const result = await runPublish({
      resolvedPost: sampleResolved,
      mode: 'publish',
      keepOpen: false,
      timeoutMs: 10000,
      baseUrls: {
        bilibili: mockServer.biliUrl,
        xiaohongshu: `${mockServer.xhsUrl}?scenario=auth`
      },
      _connectFn: async () => ({
        context,
        disconnect: async () => {}
      })
    });

    assert.equal(result.ok, false);
    assert.equal(result.results.length, 2);
    assert.equal(result.results[0].platform, 'bilibili');
    assert.equal(result.results[0].status, 'PUBLISHED');
    assert.equal(result.results[1].platform, 'xiaohongshu');
    assert.equal(result.results[1].status, 'AUTH_REQUIRED');

    // Bilibili tab closed because PUBLISHED & !keepOpen; Xiaohongshu tab kept open for login.
    assert.equal(context.pages().length, 1);
    assert.match(context.pages()[0].url(), /\/xhs\/login/);

    const state = mockServer.getState();
    assert.equal(state.bili.publishClicked, true);
    assert.equal(state.xhs.publishClicked, false);
  });
});

test('E2E checkPlatformLogin reports loggedIn true on normal pages and false on auth redirect', async () => {
  await withFreshContext(async (context) => {
    const startMs = Date.now();
    const loggedInStatus = await checkPlatformLogin({
      context,
      platforms: ['bilibili', 'xiaohongshu'],
      baseUrls: {
        bilibili: mockServer.biliUrl,
        xiaohongshu: mockServer.xhsUrl
      },
      timeoutMs: 8000
    });

    assert.equal(loggedInStatus.bilibili.loggedIn, true);
    assert.match(loggedInStatus.bilibili.url, /\/bili\/new-edit/);
    assert.equal(loggedInStatus.xiaohongshu.loggedIn, true);
    assert.match(loggedInStatus.xiaohongshu.url, /\/xhs\/publish/);

    const loggedOutStatus = await checkPlatformLogin({
      context,
      platforms: ['bilibili', 'xiaohongshu'],
      baseUrls: {
        bilibili: `${mockServer.biliUrl}?scenario=auth`,
        xiaohongshu: `${mockServer.xhsUrl}?scenario=auth`
      },
      timeoutMs: 8000
    });

    const elapsedMs = Date.now() - startMs;
    assert.ok(elapsedMs < 5000, `Expected checkPlatformLogin to complete under 5000ms, took ${elapsedMs}ms`);
    assert.equal(loggedOutStatus.bilibili.loggedIn, false);
    assert.match(loggedOutStatus.bilibili.url, /\/bili\/passport-login/);
    assert.equal(loggedOutStatus.xiaohongshu.loggedIn, false);
    assert.match(loggedOutStatus.xiaohongshu.url, /\/xhs\/login/);
    assert.equal(context.pages().length, 0, 'checkPlatformLogin must close its temporary probe tabs');
  });
});

test('E2E failure captures screenshot into debugDir ONLY on FAILED and rejects invalid mode', async () => {
  const debugDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-xhs-fail-debug-'));
  try {
    await withFreshContext(async (context) => {
      const brokenReceipt = await publishToBilibili({
        context,
        post: sampleResolved,
        mode: 'prefill',
        timeoutMs: 1200,
        debugDir,
        baseUrl: `${mockServer.biliUrl}?scenario=broken`
      });

      assert.equal(brokenReceipt.platform, 'bilibili');
      assert.equal(brokenReceipt.status, 'FAILED');
      assert.ok(brokenReceipt.debugScreenshot, 'Expected debugScreenshot path on FAILED');
      assert.equal(path.dirname(brokenReceipt.debugScreenshot), path.resolve(debugDir));
      const stat = await fs.stat(brokenReceipt.debugScreenshot);
      assert.ok(stat.size > 0, 'Expected non-empty PNG screenshot on FAILED');

      await assert.rejects(
        () =>
          runPublish({
            resolvedPost: sampleResolved,
            mode: 'invalid-mode',
            _connectFn: async () => ({ context, disconnect: async () => {} })
          }),
        /Invalid publish mode/i
      );
    });
  } finally {
    await fs.rm(debugDir, { recursive: true, force: true });
  }
});

test('E2E multi-image upload and unhandled adapter exception isolation in runPublish', async () => {
  const sampleCover = sampleResolved.bili.images[0];
  const multiImagePost = {
    ...sampleResolved,
    bili: {
      ...sampleResolved.bili,
      images: [sampleCover, sampleCover]
    },
    xhs: {
      ...sampleResolved.xhs,
      images: [sampleCover, sampleCover]
    }
  };

  await withFreshContext(async (context) => {
    const multiResult = await runPublish({
      resolvedPost: multiImagePost,
      mode: 'publish',
      keepOpen: false,
      timeoutMs: 10000,
      baseUrls: {
        bilibili: mockServer.biliUrl,
        xiaohongshu: mockServer.xhsUrl
      },
      _connectFn: async () => ({
        context,
        disconnect: async () => {}
      })
    });

    assert.equal(multiResult.ok, true);
    assert.equal(multiResult.results[0].imageCount, 2);
    assert.equal(multiResult.results[1].imageCount, 2);
    const state = mockServer.getState();
    assert.equal(state.bili.lastImageCount, 2);
    assert.equal(state.xhs.lastImageCount, 2);

    mockServer.resetState();

    const isolatedResult = await runPublish({
      resolvedPost: sampleResolved,
      mode: 'publish',
      keepOpen: false,
      timeoutMs: 8000,
      adapters: {
        bilibili: async () => {
          throw new Error('simulated adapter crash');
        }
      },
      baseUrls: {
        xiaohongshu: mockServer.xhsUrl
      },
      _connectFn: async () => ({
        context,
        disconnect: async () => {}
      })
    });

    assert.equal(isolatedResult.ok, false);
    assert.equal(isolatedResult.results.length, 2);
    assert.equal(isolatedResult.results[0].platform, 'bilibili');
    assert.equal(isolatedResult.results[0].status, 'FAILED');
    assert.match(isolatedResult.results[0].message, /simulated adapter crash/);
    assert.equal(isolatedResult.results[1].platform, 'xiaohongshu');
    assert.equal(isolatedResult.results[1].status, 'PUBLISHED');
  });
});

test('E2E Fix Round 1: Tier-3 body fallback avoids overwriting title input on Bilibili and Xiaohongshu', async () => {
  await withFreshContext(async (context) => {
    const biliReceipt = await publishToBilibili({
      context,
      post: sampleResolved,
      mode: 'publish',
      timeoutMs: 8000,
      baseUrl: `${mockServer.biliUrl}?scenario=tier3-textarea`
    });
    assert.equal(biliReceipt.status, 'PUBLISHED');

    const xhsReceipt = await publishToXiaohongshu({
      context,
      post: sampleResolved,
      mode: 'publish',
      timeoutMs: 8000,
      baseUrl: `${mockServer.xhsUrl}?scenario=tier3-textarea`
    });
    assert.equal(xhsReceipt.status, 'PUBLISHED');

    const state = mockServer.getState();
    assert.equal(state.bili.lastTitle, sampleResolved.bili.title);
    assert.match(state.bili.lastBodyText, /为什么需要单源发布/);
    assert.equal(state.xhs.lastTitle, sampleResolved.xhs.title);
    assert.match(state.xhs.lastBodyText, /为什么需要单源发布/);
  });
});

test('E2E Fix Round 1: in-page login modal overlays trigger AUTH_REQUIRED even when editor controls remain visible underneath', async () => {
  await withFreshContext(async (context) => {
    const biliModalAuth = await publishToBilibili({
      context,
      post: sampleResolved,
      mode: 'publish',
      timeoutMs: 8000,
      baseUrl: `${mockServer.biliUrl}?scenario=auth-modal`
    });
    assert.equal(biliModalAuth.status, 'AUTH_REQUIRED');
    assert.equal(biliModalAuth.debugScreenshot, null);

    const xhsModalAuth = await publishToXiaohongshu({
      context,
      post: sampleResolved,
      mode: 'publish',
      timeoutMs: 8000,
      baseUrl: `${mockServer.xhsUrl}?scenario=auth-modal`
    });
    assert.equal(xhsModalAuth.status, 'AUTH_REQUIRED');
    assert.equal(xhsModalAuth.debugScreenshot, null);

    const loginCheck = await checkPlatformLogin({
      context,
      platforms: ['bilibili', 'xiaohongshu'],
      baseUrls: {
        bilibili: `${mockServer.biliUrl}?scenario=auth-modal`,
        xiaohongshu: `${mockServer.xhsUrl}?scenario=auth-modal`
      },
      timeoutMs: 8000
    });
    assert.equal(loginCheck.bilibili.loggedIn, false);
    assert.equal(loginCheck.xiaohongshu.loggedIn, false);

    const state = mockServer.getState();
    assert.equal(state.bili.publishClicked, false);
    assert.equal(state.xhs.publishClicked, false);
  });
});

test('E2E Fix Round 1: XHS excludes video file input before tab switch and never uploads images to video input', async () => {
  await withFreshContext(async (context) => {
    // Dynamic image input without "image" in accept forces Tier-2 selector while video input exists first.
    const dynamicReceipt = await publishToXiaohongshu({
      context,
      post: sampleResolved,
      mode: 'publish',
      timeoutMs: 8000,
      baseUrl: `${mockServer.xhsUrl}?scenario=video-first-dynamic`
    });
    assert.equal(dynamicReceipt.status, 'PUBLISHED');
    let state = mockServer.getState();
    assert.equal(state.xhs.tabSwitchedToImage, true);
    assert.equal(state.xhs.videoInputUsed, false);
    assert.equal(state.xhs.lastImageCount, sampleResolved.xhs.images.length);

    mockServer.resetState();

    // Video-only page with no image tab/input must never match <input accept="video/..."> as ready/upload target.
    const videoOnlyReceipt = await publishToXiaohongshu({
      context,
      post: sampleResolved,
      mode: 'prefill',
      timeoutMs: 1200,
      baseUrl: `${mockServer.xhsUrl}?scenario=video-only`
    });
    assert.equal(videoOnlyReceipt.status, 'FAILED');
    state = mockServer.getState();
    assert.equal(state.xhs.videoInputUsed, false);
  });
});

test('runner forwards chromePath, cdpUrl, and profileDir to connectOrLaunchBrowser in checkPlatformLogin and runPublish', async () => {
  const customProfileDir = path.join(os.tmpdir(), 'bili-xhs-custom-profile');
  const customChromePath = path.join(os.tmpdir(), 'custom-chrome', 'chrome.exe');

  await withFreshContext(async (context) => {
    const checkConnectCalls = [];
    let checkDisconnected = false;
    const statuses = await checkPlatformLogin({
      platforms: ['bilibili'],
      baseUrls: { bilibili: mockServer.biliUrl },
      cdpUrl: 'http://127.0.0.1:9222',
      profileDir: customProfileDir,
      chromePath: customChromePath,
      timeoutMs: 8000,
      _connectFn: async (opts) => {
        checkConnectCalls.push(opts);
        return {
          context,
          disconnect: async () => {
            checkDisconnected = true;
          }
        };
      }
    });

    assert.equal(statuses.bilibili.loggedIn, true);
    assert.equal(checkDisconnected, true);
    assert.deepEqual(checkConnectCalls, [
      {
        cdpUrl: 'http://127.0.0.1:9222',
        profileDir: customProfileDir,
        chromePath: customChromePath
      }
    ]);

    const publishConnectCalls = [];
    let publishDisconnected = false;
    const publishResult = await runPublish({
      resolvedPost: {
        ...sampleResolved,
        platforms: ['bilibili']
      },
      mode: 'prefill',
      cdpUrl: 'http://127.0.0.1:9333',
      profileDir: customProfileDir,
      chromePath: customChromePath,
      timeoutMs: 8000,
      baseUrls: { bilibili: mockServer.biliUrl },
      _connectFn: async (opts) => {
        publishConnectCalls.push(opts);
        return {
          context,
          disconnect: async () => {
            publishDisconnected = true;
          }
        };
      }
    });

    assert.equal(publishResult.ok, true);
    assert.equal(publishDisconnected, true);
    assert.deepEqual(publishConnectCalls, [
      {
        cdpUrl: 'http://127.0.0.1:9333',
        profileDir: customProfileDir,
        chromePath: customChromePath
      }
    ]);
  });
});
