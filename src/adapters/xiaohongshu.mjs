import {
  DEFAULT_TIMEOUT_MS,
  buildReceipt,
  captureFailureScreenshot,
  findAttachedLocator,
  findVisibleLocator,
  hasAuthGate,
  hasVisibleCaptcha,
  insertLinesIntoContentEditable,
  normalizeTextLines,
  remainingTime,
  sleep,
  uploadFilesToInput,
  verifyEditorText
} from './common.mjs';

export const XHS_PUBLISH_URL = 'https://creator.xiaohongshu.com/publish/publish?from=tab_switch&target=image';

const XHS_AUTH_URL_PATTERNS = [
  /passport\.xiaohongshu\.com/i,
  /\/xhs\/login/i,
  /\/login(\b|\/|\?)/i
];
const XHS_AUTH_TEXT_REGEX = /扫码登录|手机号登录|短信登录|登录小红书|请先登录/;

const XHS_IMAGE_TAB_BUILDERS = [
  (r) => r.getByRole('tab', { name: /上传图文/ }),
  (r) => r.getByRole('button', { name: /上传图文/ }),
  (r) => r.locator('.creator-tab, [role="tab"], button, span, div').filter({ hasText: /^上传图文$/ })
];

const XHS_VIDEO_TAB_BUILDERS = [
  (r) => r.getByRole('tab', { name: /上传视频/ }),
  (r) => r.getByRole('button', { name: /上传视频/ })
];

const XHS_TOOLTIP_BUILDERS = [
  (r) => r.getByRole('button', { name: /我知道了|关闭新功能引导/ }),
  (r) => r.getByText(/^(我知道了|关闭新功能引导)$/)
];

const XHS_TITLE_BUILDERS = [
  (r) => r.getByPlaceholder('填写标题会有更多赞哦'),
  (r) => r.getByPlaceholder(/填写标题|输入标题/),
  (r) => r.locator('input[maxlength="20"], [data-testid="xhs-title"], [class*="title" i] input')
];

const XHS_BODY_BUILDERS = [
  (r) => r.locator('#post-textarea[contenteditable="true"], #xhs-body[contenteditable="true"], .ql-editor[contenteditable="true"]'),
  (r) => r.locator('[contenteditable="true"]'),
  (r) => r.locator('[role="textbox"]:not(input):not([placeholder*="标题"]), textarea:not([placeholder*="标题"])')
];

const XHS_FILE_INPUT_BUILDERS = [
  (r) => r.locator('#xhs-image-input, input[type="file"][accept*="image"]'),
  (r) =>
    r.locator(
      'input[type="file"].upload-input:not([accept*="video" i]):not([accept*=".mp4" i]):not([accept*=".mov" i]), input[type="file"]:not([accept*="video" i]):not([accept*=".mp4" i]):not([accept*=".mov" i])'
    )
];

const XHS_TAG_POPUP_BUILDERS = [
  (r) => r.locator('#xhs-tag-popup, [data-testid="xhs-tag-popup"], [role="listbox"], [class*="tag-popup" i], [class*="topic" i][class*="dropdown" i]')
];

const XHS_IMAGE_PREVIEW_SELECTOR =
  '#xhs-image-list img, [data-testid="xhs-image-list"] img, [class*="upload" i] img, [class*="preview" i] img, img[src^="blob:"], img[src^="data:"]';

const XHS_PUBLISH_BUTTON_BUILDERS = [
  (r) => r.getByRole('button', { name: /^发布$/ }),
  (r) => r.getByRole('button', { name: /发布笔记|发布/ }),
  (r) => r.locator('button[class*="publish" i], button[class*="submit" i]')
];

const XHS_SUCCESS_BUILDERS = [
  (r) => r.getByText(/发布成功|笔记已发布|已提交/)
];

function resolveXhsPost(post) {
  const xhs = post?.xhs && typeof post.xhs === 'object' ? post.xhs : {};
  const title = String(xhs.title ?? post?.title ?? '').trim();
  const body = String(post?.body ?? xhs.body ?? '').trim();
  const tags = Array.isArray(xhs.tags)
    ? xhs.tags
    : Array.isArray(post?.tags)
      ? post.tags
      : [];
  const images = Array.isArray(xhs.images)
    ? xhs.images
    : Array.isArray(post?.images)
      ? post.images
      : [];
  return { title, body, tags, images };
}

async function checkXhsAuth(page) {
  return await hasAuthGate(page, {
    urlPatterns: XHS_AUTH_URL_PATTERNS,
    textRegex: XHS_AUTH_TEXT_REGEX,
    editorBuilders: [...XHS_TITLE_BUILDERS, ...XHS_IMAGE_TAB_BUILDERS, ...XHS_VIDEO_TAB_BUILDERS]
  });
}

async function waitForXhsReady(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (XHS_AUTH_URL_PATTERNS.some((pattern) => pattern.test(page.url()))) {
      return 'AUTH_REQUIRED';
    }
    if (await checkXhsAuth(page)) {
      return 'AUTH_REQUIRED';
    }
    if (await hasVisibleCaptcha([page])) {
      return 'CAPTCHA_REQUIRED';
    }

    const readyControl = await findVisibleLocator([page], [
      ...XHS_TITLE_BUILDERS,
      ...XHS_IMAGE_TAB_BUILDERS,
      ...XHS_FILE_INPUT_BUILDERS
    ]);
    if (readyControl) {
      return 'READY';
    }

    await sleep(Math.min(100, Math.max(10, deadline - Date.now())));
  }

  return 'TIMEOUT';
}

async function dismissXhsTooltips(page, timeoutMs = 2000) {
  for (let i = 0; i < 3; i += 1) {
    const tooltipBtn = await findVisibleLocator([page], XHS_TOOLTIP_BUILDERS);
    if (!tooltipBtn) return;
    await tooltipBtn.locator.click({ timeout: timeoutMs });
    await sleep(50);
  }
}

async function ensureXhsImageTab(page, timeoutMs) {
  const imageTab = await findVisibleLocator([page], XHS_IMAGE_TAB_BUILDERS);
  if (!imageTab) return;

  const isSelected = await imageTab.locator.getAttribute('aria-selected', { timeout: 1000 }).catch(() => null);
  const hasActiveClass = await imageTab.locator
    .evaluate((el) => el.classList.contains('active'), undefined, { timeout: 1000 })
    .catch(() => false);
  if (isSelected === 'true' || hasActiveClass) {
    return;
  }

  await imageTab.locator.click({ timeout: Math.min(timeoutMs, 5000) });
  const deadline = Date.now() + Math.min(timeoutMs, 5000);
  while (Date.now() < deadline) {
    const imgInput = await findAttachedLocator([page], XHS_FILE_INPUT_BUILDERS);
    if (imgInput) return;
    await sleep(50);
  }
}

async function waitForXhsEditState(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await dismissXhsTooltips(page, remainingTime(deadline, 2000));
    if (await hasVisibleCaptcha([page])) {
      return 'CAPTCHA_REQUIRED';
    }
    if (await checkXhsAuth(page)) {
      return 'AUTH_REQUIRED';
    }
    if (await findVisibleLocator([page], XHS_TITLE_BUILDERS)) {
      return 'EDIT_READY';
    }
    await sleep(Math.min(100, Math.max(10, deadline - Date.now())));
  }
  return 'TIMEOUT';
}

async function insertXhsTags({ page, bodyLocator, tags }) {
  if (tags.length === 0) return;

  await page.keyboard.press('Enter');
  for (let i = 0; i < tags.length; i += 1) {
    const tag = String(tags[i] ?? '').replace(/^#+/, '').trim();
    if (!tag) continue;
    if (i > 0) {
      await page.keyboard.type(' ');
    }
    await page.keyboard.type('#', { delay: 15 });
    await page.keyboard.insertText(tag);
    await sleep(60);
    await page.keyboard.press('Space');
    await sleep(40);

    // Ensure any tag suggestion popup is cleanly dismissed without altering tag text.
    const popupStillOpen = await findVisibleLocator([page], XHS_TAG_POPUP_BUILDERS);
    if (popupStillOpen) {
      await page.keyboard.press('Escape');
      await sleep(30);
    }
  }
  await bodyLocator.evaluate((el) => el.blur(), undefined, { timeout: 2000 }).catch(() => {});
}

async function waitForXhsImagePreviews(page, expectedCount, timeoutMs) {
  if (expectedCount <= 0) return 0;
  const deadline = Date.now() + timeoutMs;
  let lastCount = 0;
  while (Date.now() < deadline) {
    lastCount = await page.locator(XHS_IMAGE_PREVIEW_SELECTOR).count().catch(() => 0);
    if (lastCount >= expectedCount) {
      return lastCount;
    }
    await sleep(Math.min(100, Math.max(10, deadline - Date.now())));
  }
  return lastCount;
}

async function waitForXhsPublishOutcome(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await hasVisibleCaptcha([page])) {
      return 'CAPTCHA_REQUIRED';
    }
    if (await checkXhsAuth(page)) {
      return 'AUTH_REQUIRED';
    }
    if (/published=true/i.test(page.url())) {
      return 'PUBLISHED';
    }
    if (await findVisibleLocator([page], XHS_SUCCESS_BUILDERS)) {
      return 'PUBLISHED';
    }
    await sleep(Math.min(100, Math.max(10, deadline - Date.now())));
  }
  return 'TIMEOUT';
}

/**
 * Probe Xiaohongshu creator login status in a temporary tab without modifying account state.
 */
export async function checkXiaohongshuLogin({ context, baseUrl = XHS_PUBLISH_URL, timeoutMs = 15000 }) {
  const page = await context.newPage();
  const deadline = Date.now() + timeoutMs;
  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: remainingTime(deadline, timeoutMs) });
    const status = await waitForXhsReady(page, remainingTime(deadline, timeoutMs));
    return { loggedIn: status === 'READY', url: page.url() };
  } finally {
    if (!page.isClosed()) {
      await page.close().catch(() => {});
    }
  }
}

/**
 * Prefill or publish a graphic note on Xiaohongshu Creator Platform.
 */
export async function publishToXiaohongshu({
  context,
  post,
  mode = 'prefill',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  debugDir,
  baseUrl = XHS_PUBLISH_URL
}) {
  const startedAt = Date.now();
  const { title, body, tags, images } = resolveXhsPost(post);

  if (mode !== 'prefill' && mode !== 'publish') {
    throw new Error(`Invalid publish mode "${mode}". Expected "prefill" or "publish".`);
  }

  const deadline = startedAt + timeoutMs;
  const page = await context.newPage();

  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: remainingTime(deadline, timeoutMs) });

    const readyStatus = await waitForXhsReady(page, remainingTime(deadline, timeoutMs));
    if (readyStatus === 'AUTH_REQUIRED') {
      return buildReceipt({
        platform: 'xiaohongshu',
        status: 'AUTH_REQUIRED',
        title,
        imageCount: images.length,
        startedAt,
        message: 'Xiaohongshu login required. Sign in manually in the open browser tab and retry.',
        url: page.url()
      });
    }
    if (readyStatus === 'CAPTCHA_REQUIRED') {
      return buildReceipt({
        platform: 'xiaohongshu',
        status: 'CAPTCHA_REQUIRED',
        title,
        imageCount: images.length,
        startedAt,
        message: 'Xiaohongshu verification/CAPTCHA detected. Complete it manually in the open tab.',
        url: page.url()
      });
    }
    if (readyStatus !== 'READY') {
      const screenshot = await captureFailureScreenshot(page, debugDir, 'xiaohongshu');
      return buildReceipt({
        platform: 'xiaohongshu',
        status: 'FAILED',
        title,
        imageCount: images.length,
        startedAt,
        message: 'Timed out waiting for Xiaohongshu publish page to load.',
        url: page.url(),
        debugScreenshot: screenshot
      });
    }

    await dismissXhsTooltips(page, remainingTime(deadline, 2000));

    // 1. If still on landing upload screen, switch from 上传视频 -> 上传图文 and upload images.
    const alreadyInEdit = await findVisibleLocator([page], XHS_TITLE_BUILDERS);
    if (!alreadyInEdit) {
      await ensureXhsImageTab(page, remainingTime(deadline, timeoutMs));
      if (images.length === 0) {
        throw new Error('Xiaohongshu graphic notes require at least 1 image.');
      }

      const fileInputFound = await findAttachedLocator([page], XHS_FILE_INPUT_BUILDERS);
      if (!fileInputFound) {
        throw new Error('Unable to locate Xiaohongshu image upload input.');
      }
      await uploadFilesToInput(fileInputFound.locator, images, remainingTime(deadline, timeoutMs));

      const editState = await waitForXhsEditState(page, remainingTime(deadline, timeoutMs));
      if (editState === 'AUTH_REQUIRED') {
        return buildReceipt({
          platform: 'xiaohongshu',
          status: 'AUTH_REQUIRED',
          title,
          imageCount: images.length,
          startedAt,
          message: 'Xiaohongshu session expired during upload. Sign in manually in the open tab.',
          url: page.url()
        });
      }
      if (editState === 'CAPTCHA_REQUIRED') {
        return buildReceipt({
          platform: 'xiaohongshu',
          status: 'CAPTCHA_REQUIRED',
          title,
          imageCount: images.length,
          startedAt,
          message: 'Xiaohongshu verification/CAPTCHA detected during upload. Complete it manually in the open tab.',
          url: page.url()
        });
      }
      if (editState !== 'EDIT_READY') {
        throw new Error('Timed out waiting for Xiaohongshu edit panel after image upload.');
      }
    }

    // 2. Dismiss onboarding tooltip overlay if visible.
    await dismissXhsTooltips(page, remainingTime(deadline, 2000));

    // 3. Fill title and verify exact value.
    const titleFound = await findVisibleLocator([page], XHS_TITLE_BUILDERS);
    if (!titleFound) {
      throw new Error('Unable to locate Xiaohongshu title input.');
    }
    const stepTimeout = remainingTime(deadline, timeoutMs);
    await titleFound.locator.click({ timeout: stepTimeout });
    await titleFound.locator.fill(title, { timeout: stepTimeout });
    const actualTitle = await titleFound.locator.inputValue({ timeout: stepTimeout });
    if (actualTitle !== title) {
      throw new Error(`Xiaohongshu title mismatch after fill: expected "${title}", got "${actualTitle}".`);
    }

    await dismissXhsTooltips(page, remainingTime(deadline, 2000));

    // 4. Fill body paragraphs and #tags cleanly, closing topic dropdowns.
    const bodyFound = await findVisibleLocator([page], XHS_BODY_BUILDERS);
    if (!bodyFound) {
      throw new Error('Unable to locate Xiaohongshu contenteditable body editor.');
    }
    const textLines = normalizeTextLines(body);
    const cleanTags = tags.map((t) => String(t ?? '').replace(/^#+/, '').trim()).filter(Boolean);
    await insertLinesIntoContentEditable({
      page,
      editorLocator: bodyFound.locator,
      lines: textLines,
      appendToEnd: false,
      timeoutMs: remainingTime(deadline, timeoutMs)
    });
    await insertXhsTags({ page, bodyLocator: bodyFound.locator, tags: cleanTags });

    // 5. DOM verification before PREFILLED or clicking 发布.
    if (await checkXhsAuth(page)) {
      return buildReceipt({
        platform: 'xiaohongshu',
        status: 'AUTH_REQUIRED',
        title,
        imageCount: images.length,
        startedAt,
        message: 'Xiaohongshu login required during editing. Sign in manually in the open tab and retry.',
        url: page.url()
      });
    }
    if (await hasVisibleCaptcha([page])) {
      return buildReceipt({
        platform: 'xiaohongshu',
        status: 'CAPTCHA_REQUIRED',
        title,
        imageCount: images.length,
        startedAt,
        message: 'Xiaohongshu verification/CAPTCHA appeared during editing. Complete it manually in the open tab.',
        url: page.url()
      });
    }

    const expectedFragments = [
      ...textLines.filter((line) => line.trim().length > 0),
      ...cleanTags.map((t) => `#${t}`)
    ];
    await verifyEditorText(bodyFound.locator, expectedFragments, remainingTime(deadline, timeoutMs));

    const previewImages = await waitForXhsImagePreviews(page, images.length, remainingTime(deadline, 5000));
    if (previewImages < images.length) {
      throw new Error(`Expected at least ${images.length} uploaded image(s) on Xiaohongshu, found ${previewImages}.`);
    }

    const strayPopup = await findVisibleLocator([page], XHS_TAG_POPUP_BUILDERS);
    if (strayPopup) {
      await page.keyboard.press('Escape').catch(() => {});
    }

    const publishBtnFound = await findVisibleLocator([page], XHS_PUBLISH_BUTTON_BUILDERS);
    if (!publishBtnFound) {
      throw new Error('Unable to locate Xiaohongshu 发布 button.');
    }

    if (mode !== 'publish') {
      return buildReceipt({
        platform: 'xiaohongshu',
        status: 'PREFILLED',
        title,
        imageCount: images.length,
        startedAt,
        message: 'Xiaohongshu note prefilled and DOM verified (Publish button not clicked).',
        url: page.url()
      });
    }

    // 6. Explicit publish mode: click 发布 and await confirmation or CAPTCHA/AUTH gate.
    await publishBtnFound.locator.click({ timeout: remainingTime(deadline, timeoutMs) });
    const outcome = await waitForXhsPublishOutcome(page, remainingTime(deadline, timeoutMs));

    if (outcome === 'CAPTCHA_REQUIRED') {
      return buildReceipt({
        platform: 'xiaohongshu',
        status: 'CAPTCHA_REQUIRED',
        title,
        imageCount: images.length,
        startedAt,
        message: 'Xiaohongshu requested verification/CAPTCHA on publish. Complete it manually in the open tab.',
        url: page.url()
      });
    }
    if (outcome === 'AUTH_REQUIRED') {
      return buildReceipt({
        platform: 'xiaohongshu',
        status: 'AUTH_REQUIRED',
        title,
        imageCount: images.length,
        startedAt,
        message: 'Xiaohongshu session expired on publish. Sign in manually in the open tab and retry.',
        url: page.url()
      });
    }
    if (outcome !== 'PUBLISHED') {
      const screenshot = await captureFailureScreenshot(page, debugDir, 'xiaohongshu');
      return buildReceipt({
        platform: 'xiaohongshu',
        status: 'FAILED',
        title,
        imageCount: images.length,
        startedAt,
        message: 'Clicked Xiaohongshu 发布 button but did not observe publish confirmation before timeout.',
        url: page.url(),
        debugScreenshot: screenshot
      });
    }

    return buildReceipt({
      platform: 'xiaohongshu',
      status: 'PUBLISHED',
      title,
      imageCount: images.length,
      startedAt,
      message: 'Xiaohongshu note published and confirmed.',
      url: page.url()
    });
  } catch (err) {
    const screenshot = await captureFailureScreenshot(page, debugDir, 'xiaohongshu');
    return buildReceipt({
      platform: 'xiaohongshu',
      status: 'FAILED',
      title,
      imageCount: images.length,
      startedAt,
      message: err instanceof Error ? err.message : String(err),
      url: page.isClosed() ? baseUrl : page.url(),
      debugScreenshot: screenshot
    });
  }
}
