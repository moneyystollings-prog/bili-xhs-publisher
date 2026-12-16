import fs from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_TIMEOUT_MS = 30000;

export function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export function remainingTime(deadline, capMs = 5000) {
  return Math.max(100, Math.min(capMs, deadline - Date.now()));
}

export function buildReceipt({
  platform,
  status,
  title = '',
  imageCount = 0,
  startedAt,
  message,
  url = '',
  debugScreenshot = null
}) {
  return {
    platform,
    status,
    title,
    imageCount,
    durationMs: Math.max(0, Date.now() - startedAt),
    message,
    url,
    debugScreenshot: status === 'FAILED' ? debugScreenshot : null
  };
}

export async function captureFailureScreenshot(page, debugDir, platform) {
  if (!debugDir || !page || page.isClosed()) {
    return null;
  }
  try {
    const resolvedDir = path.resolve(debugDir);
    await fs.mkdir(resolvedDir, { recursive: true });
    const fileName = `${platform}-failed-${Date.now()}.png`;
    const filePath = path.join(resolvedDir, fileName);
    await page.screenshot({ path: filePath, fullPage: true, timeout: 5000 });
    return filePath;
  } catch {
    return null;
  }
}

export async function findVisibleLocator(roots, builders) {
  for (const root of roots) {
    if (!root) continue;
    for (const build of builders) {
      try {
        const loc = build(root).first();
        if (await loc.isVisible()) {
          return { root, locator: loc };
        }
      } catch {
        // Ignore detached frame or locator resolution errors during transition.
      }
    }
  }
  return null;
}

export async function findAttachedLocator(roots, builders) {
  for (const root of roots) {
    if (!root) continue;
    for (const build of builders) {
      try {
        const loc = build(root).first();
        if ((await loc.count()) > 0) {
          return { root, locator: loc };
        }
      } catch {
        // Ignore detached frame errors.
      }
    }
  }
  return null;
}

export async function hasVisibleCaptcha(roots) {
  const captchaBuilders = [
    (r) => r.locator('.geetest_panel, .geetest_widget, .geetest_popup_wrap'),
    (r) => r.locator('[class*="captcha" i], [id*="captcha" i], iframe[src*="captcha" i]'),
    (r) => r.locator('[role="dialog"], .modal').filter({
      hasText: /安全验证|人机验证|行为验证|滑块验证|请完成.*验证/
    })
  ];
  return Boolean(await findVisibleLocator(roots, captchaBuilders));
}

export async function hasAuthGate(page, { urlPatterns, textRegex, editorRoots = [], editorBuilders = [] }) {
  const currentUrl = page.url();
  if (urlPatterns.some((pattern) => pattern.test(currentUrl))) {
    return true;
  }

  // Check visible in-page login/QR modal overlays before short-circuiting on editor controls underneath.
  const modalRoots = editorRoots.length > 0 ? Array.from(new Set([page, ...editorRoots])) : [page];
  const loginModal = await findVisibleLocator(modalRoots, [
    (r) =>
      r
        .locator('[role="dialog"], .modal, [class*="login" i], [id*="login" i], [class*="passport" i], [id*="passport" i]')
        .filter({ hasText: textRegex })
  ]);
  if (loginModal) {
    return true;
  }

  // Only classify non-modal on-page login text as auth gate if editor controls are absent.
  if (editorBuilders.length > 0) {
    const rootsToCheck = editorRoots.length > 0 ? editorRoots : [page];
    const hasEditor = await findVisibleLocator(rootsToCheck, editorBuilders);
    if (hasEditor) {
      return false;
    }
  }

  const loginPrompt = await findVisibleLocator([page], [
    (r) => r.locator('main, form, h1, h2, p, button').filter({ hasText: textRegex })
  ]);
  return Boolean(loginPrompt);
}

export async function uploadFilesToInput(fileInput, files, timeoutMs = 5000) {
  if (!Array.isArray(files) || files.length === 0) return;
  const supportsMultiple = await fileInput
    .evaluate((el) => Boolean(el.multiple), undefined, { timeout: timeoutMs })
    .catch(() => true);
  if (supportsMultiple || files.length === 1) {
    await fileInput.setInputFiles(files, { timeout: timeoutMs });
    return;
  }
  for (const file of files) {
    await fileInput.setInputFiles(file, { timeout: timeoutMs });
  }
}

export async function placeCaretAtEnd(editorLocator, timeoutMs = 5000) {
  await editorLocator.evaluate(
    (el) => {
      el.focus();
      if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
        const len = el.value?.length ?? 0;
        el.setSelectionRange?.(len, len);
        return;
      }
      const selection = window.getSelection();
      if (!selection) return;
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    },
    undefined,
    { timeout: timeoutMs }
  );
}

export async function insertLinesIntoContentEditable({
  page,
  editorLocator,
  lines,
  appendToEnd = false,
  timeoutMs = 5000
}) {
  await editorLocator.scrollIntoViewIfNeeded({ timeout: timeoutMs });
  await editorLocator.click({ timeout: timeoutMs });

  if (appendToEnd) {
    const hasExistingContent = await editorLocator.evaluate(
      (el) => el.querySelectorAll('img').length > 0 || (el.textContent || '').trim().length > 0,
      undefined,
      { timeout: timeoutMs }
    );
    await placeCaretAtEnd(editorLocator, timeoutMs);
    if (hasExistingContent) {
      await page.keyboard.press('Enter');
    }
  } else {
    const selectAllShortcut = process.platform === 'darwin' ? 'Meta+a' : 'Control+a';
    await page.keyboard.press(selectAllShortcut);
    await page.keyboard.press('Backspace');
  }

  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0) {
      await page.keyboard.press('Enter');
    }
    const line = lines[i];
    if (line.length > 0) {
      await page.keyboard.insertText(line);
    }
  }
}

export function normalizeWhitespace(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

export async function verifyEditorText(editorLocator, expectedFragments, timeoutMs = 5000) {
  const isTextArea = await editorLocator
    .evaluate((el) => el.tagName === 'TEXTAREA', undefined, { timeout: timeoutMs })
    .catch(() => false);
  const rawText = isTextArea
    ? await editorLocator.inputValue({ timeout: timeoutMs })
    : await editorLocator
        .innerText({ timeout: timeoutMs })
        .catch(async () => (await editorLocator.textContent({ timeout: timeoutMs })) ?? '');
  const normalizedActual = normalizeWhitespace(rawText);
  for (const fragment of expectedFragments) {
    const needle = normalizeWhitespace(fragment);
    if (!needle) continue;
    if (!normalizedActual.includes(needle)) {
      throw new Error(`DOM verification failed: editor missing expected text "${needle}".`);
    }
  }
  return normalizedActual;
}

export function normalizeTextLines(body) {
  return String(body ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
}
