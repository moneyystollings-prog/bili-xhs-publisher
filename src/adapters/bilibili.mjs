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
  placeCaretAtEnd,
  remainingTime,
  sleep,
  uploadFilesToInput,
  verifyEditorText
} from './common.mjs';

export const BILIBILI_EDIT_URL = 'https://member.bilibili.com/platform/upload/text/new-edit';

const BILI_AUTH_URL_PATTERNS = [
  /passport\.bilibili\.com/i,
  /\/bili\/passport-login/i,
  /\/login(\b|\/|\?)/i
];
const BILI_AUTH_TEXT_REGEX = /扫码登录|密码登录|登录\s*bilibili|请先登录/;

const BILI_TITLE_BUILDERS = [
  (r) => r.getByPlaceholder('请输入标题（建议30字以内）'),
  (r) => r.getByPlaceholder(/请输入标题|标题/),
  (r) => r.locator('input[maxlength="30"], textarea[maxlength="30"], [data-testid="bili-title"], [class*="title" i] input, [class*="title" i] textarea')
];

const BILI_BODY_BUILDERS = [
  (r) => r.locator('.ProseMirror[contenteditable="true"]'),
  (r) => r.locator('[contenteditable="true"][role="textbox"], [contenteditable="true"]'),
  (r) => r.locator('[role="textbox"]:not(input):not([placeholder*="标题"]), textarea:not([placeholder*="标题"])')
];

const BILI_FILE_INPUT_BUILDERS = [
  (r) => r.locator('input[type="file"][accept*="image"]'),
  (r) => r.locator('input[type="file"]')
];

const BILI_TOOLBAR_IMAGE_BUILDERS = [
  (r) => r.getByRole('button', { name: /图片/ }),
  (r) => r.locator('[aria-label*="图片" i], [title*="图片" i], button[class*="image" i]')
];

const BILI_PUBLISH_BUTTON_BUILDERS = [
  (r) => r.getByRole('button', { name: /^发布$/ }),
  (r) => r.getByRole('button', { name: /发布专栏|发布文章|发布/ }),
  (r) => r.locator('button[class*="publish" i], button[class*="submit" i]')
];

const BILI_SUCCESS_BUILDERS = [
  (r) => r.getByText(/你的专栏已提交成功|点击查看|提交成功/)
];

function resolveBiliPost(post) {
  const bili = post?.bili && typeof post.bili === 'object' ? post.bili : {};
  const title = String(bili.title ?? post?.title ?? '').trim();
  const body = String(post?.body ?? bili.body ?? '').trim();
  const tags = Array.isArray(bili.tags)
    ? bili.tags
    : Array.isArray(post?.tags)
      ? post.tags
      : [];
  const images = Array.isArray(bili.images)
    ? bili.images
    : Array.isArray(post?.images)
      ? post.images
      : [];
  const imagePosition = String(bili.imagePosition ?? post?.imagePosition ?? post?.bili_image_position ?? 'bottom')
    .trim()
    .toLowerCase();

  return { title, body, tags, images, imagePosition };
}

async function getBiliEditorFrame(page) {
  const byUrl = page.frames().find((f) => /read-editor|york/i.test(f.url()));
  if (byUrl) return byUrl;

  const iframeLocator = page.locator('iframe[src*="read-editor"], iframe[src*="york"]').first();
  if ((await iframeLocator.count()) === 0) {
    return null;
  }
  const iframeElement = await iframeLocator.elementHandle({ timeout: 500 }).catch(() => null);
  if (!iframeElement) return null;
  return await iframeElement.contentFrame().catch(() => null);
}

async function checkBiliAuth(page, editorFrame) {
  return await hasAuthGate(page, {
    urlPatterns: BILI_AUTH_URL_PATTERNS,
    textRegex: BILI_AUTH_TEXT_REGEX,
    editorRoots: editorFrame ? [editorFrame, page] : [page],
    editorBuilders: BILI_TITLE_BUILDERS
  });
}

async function waitForBiliEditorContext(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (BILI_AUTH_URL_PATTERNS.some((pattern) => pattern.test(page.url()))) {
      return { kind: 'AUTH_REQUIRED', roots: [page] };
    }

    const editorFrame = await getBiliEditorFrame(page);
    const roots = editorFrame ? [editorFrame, page] : [page];

    if (await checkBiliAuth(page, editorFrame)) {
      return { kind: 'AUTH_REQUIRED', roots };
    }
    if (await hasVisibleCaptcha(roots)) {
      return { kind: 'CAPTCHA_REQUIRED', roots };
    }

    const titleFound = await findVisibleLocator(roots, BILI_TITLE_BUILDERS);
    if (titleFound) {
      return { kind: 'READY', editorRoot: titleFound.root, titleLocator: titleFound.locator, roots };
    }

    await sleep(Math.min(100, Math.max(10, deadline - Date.now())));
  }

  return { kind: 'TIMEOUT', roots: [page] };
}

async function uploadBiliImages({ page, editorRoot, images, timeoutMs }) {
  if (images.length === 0) return;

  const deadline = Date.now() + timeoutMs;
  const roots = editorRoot === page ? [page] : [editorRoot, page];
  const initialCount = await editorRoot.locator('img').count().catch(() => 0);

  const attachedInput = await findAttachedLocator(roots, BILI_FILE_INPUT_BUILDERS);
  if (attachedInput) {
    await uploadFilesToInput(attachedInput.locator, images, remainingTime(deadline, timeoutMs));
  } else {
    const toolbarBtn = await findVisibleLocator(roots, BILI_TOOLBAR_IMAGE_BUILDERS);
    if (!toolbarBtn) {
      throw new Error('Unable to locate Bilibili image upload input or toolbar button.');
    }
    const [firstChooser] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: remainingTime(deadline, 5000) }),
      toolbarBtn.locator.click({ timeout: remainingTime(deadline, 5000) })
    ]);
    if (firstChooser.isMultiple() || images.length === 1) {
      await firstChooser.setFiles(images);
    } else {
      await firstChooser.setFiles(images[0]);
      for (let i = 1; i < images.length; i += 1) {
        const [nextChooser] = await Promise.all([
          page.waitForEvent('filechooser', { timeout: remainingTime(deadline, 5000) }),
          toolbarBtn.locator.click({ timeout: remainingTime(deadline, 5000) })
        ]);
        await nextChooser.setFiles(images[i]);
      }
    }
  }

  const targetCount = initialCount + images.length;
  while (Date.now() < deadline) {
    const currentCount = await editorRoot.locator('img').count().catch(() => 0);
    if (currentCount >= targetCount) {
      return;
    }
    await sleep(Math.min(100, Math.max(10, deadline - Date.now())));
  }

  throw new Error(`Timed out waiting for ${images.length} uploaded image(s) to render in Bilibili editor.`);
}

async function waitForBiliPublishOutcome(page, editorRoot, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const roots = editorRoot === page ? [page] : [editorRoot, page];

  while (Date.now() < deadline) {
    if (await hasVisibleCaptcha(roots)) {
      return 'CAPTCHA_REQUIRED';
    }
    if (await checkBiliAuth(page, editorRoot === page ? null : editorRoot)) {
      return 'AUTH_REQUIRED';
    }
    if (await findVisibleLocator(roots, BILI_SUCCESS_BUILDERS)) {
      return 'PUBLISHED';
    }
    if (/\/read\/cv|published=true/i.test(page.url())) {
      return 'PUBLISHED';
    }
    await sleep(Math.min(100, Math.max(10, deadline - Date.now())));
  }

  return 'TIMEOUT';
}

/**
 * Probe Bilibili login status in a temporary tab without modifying account state.
 */
export async function checkBilibiliLogin({ context, baseUrl = BILIBILI_EDIT_URL, timeoutMs = 15000 }) {
  const page = await context.newPage();
  const deadline = Date.now() + timeoutMs;
  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: remainingTime(deadline, timeoutMs) });
    const status = await waitForBiliEditorContext(page, remainingTime(deadline, timeoutMs));
    return { loggedIn: status.kind === 'READY', url: page.url() };
  } finally {
    if (!page.isClosed()) {
      await page.close().catch(() => {});
    }
  }
}

/**
 * Prefill or publish a graphic article on Bilibili专栏 (supports york/read-editor iframe & main-doc fallback).
 */
export async function publishToBilibili({
  context,
  post,
  mode = 'prefill',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  debugDir,
  baseUrl = BILIBILI_EDIT_URL
}) {
  const startedAt = Date.now();
  const { title, body, tags, images, imagePosition } = resolveBiliPost(post);

  if (mode !== 'prefill' && mode !== 'publish') {
    throw new Error(`Invalid publish mode "${mode}". Expected "prefill" or "publish".`);
  }

  const deadline = startedAt + timeoutMs;
  const page = await context.newPage();

  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: remainingTime(deadline, timeoutMs) });

    const readyState = await waitForBiliEditorContext(page, remainingTime(deadline, timeoutMs));
    if (readyState.kind === 'AUTH_REQUIRED') {
      return buildReceipt({
        platform: 'bilibili',
        status: 'AUTH_REQUIRED',
        title,
        imageCount: images.length,
        startedAt,
        message: 'Bilibili login required. Sign in manually in the open browser tab and retry.',
        url: page.url()
      });
    }
    if (readyState.kind === 'CAPTCHA_REQUIRED') {
      return buildReceipt({
        platform: 'bilibili',
        status: 'CAPTCHA_REQUIRED',
        title,
        imageCount: images.length,
        startedAt,
        message: 'Bilibili verification/CAPTCHA detected. Complete it manually in the open tab.',
        url: page.url()
      });
    }
    if (readyState.kind !== 'READY') {
      const screenshot = await captureFailureScreenshot(page, debugDir, 'bilibili');
      return buildReceipt({
        platform: 'bilibili',
        status: 'FAILED',
        title,
        imageCount: images.length,
        startedAt,
        message: 'Timed out waiting for Bilibili article editor to load.',
        url: page.url(),
        debugScreenshot: screenshot
      });
    }

    const { editorRoot, titleLocator, roots } = readyState;
    const stepTimeout = remainingTime(deadline, timeoutMs);

    // 1. Fill title and verify exact input value.
    await titleLocator.click({ timeout: stepTimeout });
    await titleLocator.fill(title, { timeout: stepTimeout });
    const actualTitle = await titleLocator.inputValue({ timeout: stepTimeout });
    if (actualTitle !== title) {
      throw new Error(`Bilibili title mismatch after fill: expected "${title}", got "${actualTitle}".`);
    }

    // 2. Locate contenteditable body editor.
    const bodyFound = await findVisibleLocator([editorRoot, page], BILI_BODY_BUILDERS);
    if (!bodyFound) {
      throw new Error('Unable to locate Bilibili contenteditable body editor.');
    }
    const bodyLocator = bodyFound.locator;

    const textLines = normalizeTextLines(body);
    const cleanTags = tags.map((t) => String(t ?? '').replace(/^#+/, '').trim()).filter(Boolean);
    const tagLine = cleanTags.map((t) => `#${t}`).join(' ');
    const allLines = tagLine ? [...textLines, '', tagLine] : textLines;

    // 3. Insert images and body according to imagePosition ('top' | 'bottom').
    if (images.length > 0 && imagePosition === 'top') {
      await uploadBiliImages({ page, editorRoot, images, timeoutMs: remainingTime(deadline, timeoutMs) });
      await insertLinesIntoContentEditable({
        page,
        editorLocator: bodyLocator,
        lines: allLines,
        appendToEnd: true,
        timeoutMs: remainingTime(deadline, timeoutMs)
      });
    } else {
      await insertLinesIntoContentEditable({
        page,
        editorLocator: bodyLocator,
        lines: allLines,
        appendToEnd: false,
        timeoutMs: remainingTime(deadline, timeoutMs)
      });
      if (images.length > 0) {
        await placeCaretAtEnd(bodyLocator, remainingTime(deadline, timeoutMs));
        await page.keyboard.press('Enter');
        await uploadBiliImages({ page, editorRoot, images, timeoutMs: remainingTime(deadline, timeoutMs) });
      }
    }

    // 4. DOM verification before declaring PREFILLED or clicking 发布.
    if (await checkBiliAuth(page, editorRoot === page ? null : editorRoot)) {
      return buildReceipt({
        platform: 'bilibili',
        status: 'AUTH_REQUIRED',
        title,
        imageCount: images.length,
        startedAt,
        message: 'Bilibili login required during editing. Sign in manually in the open tab and retry.',
        url: page.url()
      });
    }
    if (await hasVisibleCaptcha(roots)) {
      return buildReceipt({
        platform: 'bilibili',
        status: 'CAPTCHA_REQUIRED',
        title,
        imageCount: images.length,
        startedAt,
        message: 'Bilibili verification/CAPTCHA appeared during editing. Complete it manually in the open tab.',
        url: page.url()
      });
    }

    const expectedFragments = [
      ...textLines.filter((line) => line.trim().length > 0),
      ...cleanTags.map((t) => `#${t}`)
    ];
    await verifyEditorText(bodyLocator, expectedFragments, remainingTime(deadline, timeoutMs));

    const renderedImages = await editorRoot.locator('img').count();
    if (renderedImages < images.length) {
      throw new Error(`Expected at least ${images.length} image(s) in Bilibili editor, found ${renderedImages}.`);
    }

    const publishBtnFound = await findVisibleLocator(roots, BILI_PUBLISH_BUTTON_BUILDERS);
    if (!publishBtnFound) {
      throw new Error('Unable to locate Bilibili 发布 button.');
    }

    if (mode !== 'publish') {
      return buildReceipt({
        platform: 'bilibili',
        status: 'PREFILLED',
        title,
        imageCount: images.length,
        startedAt,
        message: 'Bilibili editor prefilled and DOM verified (Publish button not clicked).',
        url: page.url()
      });
    }

    // 5. Explicit publish mode: click 发布 and await submission or CAPTCHA/AUTH gate.
    await publishBtnFound.locator.click({ timeout: remainingTime(deadline, timeoutMs) });
    const outcome = await waitForBiliPublishOutcome(page, editorRoot, remainingTime(deadline, timeoutMs));

    if (outcome === 'CAPTCHA_REQUIRED') {
      return buildReceipt({
        platform: 'bilibili',
        status: 'CAPTCHA_REQUIRED',
        title,
        imageCount: images.length,
        startedAt,
        message: 'Bilibili requested verification/CAPTCHA on publish. Complete it manually in the open tab.',
        url: page.url()
      });
    }
    if (outcome === 'AUTH_REQUIRED') {
      return buildReceipt({
        platform: 'bilibili',
        status: 'AUTH_REQUIRED',
        title,
        imageCount: images.length,
        startedAt,
        message: 'Bilibili session expired on publish. Sign in manually in the open tab and retry.',
        url: page.url()
      });
    }
    if (outcome !== 'PUBLISHED') {
      const screenshot = await captureFailureScreenshot(page, debugDir, 'bilibili');
      return buildReceipt({
        platform: 'bilibili',
        status: 'FAILED',
        title,
        imageCount: images.length,
        startedAt,
        message: 'Clicked Bilibili 发布 button but did not observe submission confirmation before timeout.',
        url: page.url(),
        debugScreenshot: screenshot
      });
    }

    return buildReceipt({
      platform: 'bilibili',
      status: 'PUBLISHED',
      title,
      imageCount: images.length,
      startedAt,
      message: 'Bilibili article published and confirmed.',
      url: page.url()
    });
  } catch (err) {
    const screenshot = await captureFailureScreenshot(page, debugDir, 'bilibili');
    return buildReceipt({
      platform: 'bilibili',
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
