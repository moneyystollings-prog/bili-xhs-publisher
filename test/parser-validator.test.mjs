import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  parsePostFile,
  parsePostContent,
  normalizeBodyToPlainText,
  countVisualChars
} from '../src/core/post-parser.mjs';
import { validatePost } from '../src/core/validator.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SAMPLE_COVER = path.join(REPO_ROOT, 'examples', 'sample-cover.png');
const SAMPLE_POST = path.join(REPO_ROOT, 'examples', 'sample-post.md');

test('parsePostContent handles UTF-8 BOM, CRLF, CJK/space image paths, and strips Markdown cleanly', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bili-xhs-parser-'));
  try {
    const imgSubDir = path.join(tmpDir, '配图 目录');
    await fs.mkdir(imgSubDir, { recursive: true });
    const imgPath = path.join(imgSubDir, '测试 封面.png');
    await fs.copyFile(SAMPLE_COVER, imgPath);

    const raw =
      '\uFEFF' +
      [
        '---',
        'title: "统一主标题"',
        'xhs_title: "小红书专属标题"',
        'tags:',
        '  - "#效率"',
        '  - "效率"',
        '  - "#自动化"',
        'images:',
        '  - "./配图 目录/测试 封面.png"',
        '---',
        '',
        '## 第一段标题',
        '',
        '这是 **加粗** 正文，包含 `inlineCode` 与 [参考链接](https://example.com)。',
        '',
        '> 引用一段话。',
        '',
        '最后一段。'
      ].join('\r\n');

    const parsed = parsePostContent(raw, { format: 'md', baseDir: tmpDir });
    assert.equal(parsed.title, '统一主标题');
    assert.equal(parsed.xhs_title, '小红书专属标题');
    assert.deepEqual(parsed.tags, ['效率', '自动化']);
    assert.deepEqual(parsed.images, [imgPath]);
    assert.equal(parsed.bili_image_position, 'bottom');

    const expectedBody = [
      '第一段标题',
      '',
      '这是 加粗 正文，包含 inlineCode 与 参考链接。',
      '',
      '引用一段话。',
      '',
      '最后一段。'
    ].join('\n');
    assert.equal(parsed.body, expectedBody);

    const result = validatePost(parsed);
    assert.equal(result.ok, true, `Expected ok, got errors: ${result.errors.join('; ')}`);
    assert.equal(result.resolved.bili.title, '统一主标题');
    assert.equal(result.resolved.xhs.title, '小红书专属标题');
    assert.deepEqual(result.resolved.bili.tags, ['效率', '自动化']);
    assert.equal(result.resolved.bili.imagePosition, 'bottom');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('parsePostContent parses JSON post identically to Markdown', () => {
  const jsonRaw = JSON.stringify({
    title: 'JSON 标题',
    bili_title: 'B 站长标题',
    tags: ['#标签A', '标签A', '标签B'],
    bili_tags: ['#B站专属', '标签B'],
    xhs_tags: ['#小红书专属'],
    images: ['./sample-cover.png'],
    bili_image_position: 'top',
    platforms: ['bilibili', 'xiaohongshu'],
    body: '## 小标题\n\n这里是 **正文** 内容。'
  });

  const baseDir = path.join(REPO_ROOT, 'examples');
  const parsed = parsePostContent(jsonRaw, { format: 'json', baseDir });
  assert.equal(parsed.bili_title, 'B 站长标题');
  assert.equal(parsed.bili_image_position, 'top');
  assert.deepEqual(parsed.images, [SAMPLE_COVER]);
  assert.equal(parsed.body, '小标题\n\n这里是 正文 内容。');

  const res = validatePost(parsed);
  assert.equal(res.ok, true);
  assert.equal(res.resolved.bili.title, 'B 站长标题');
  assert.equal(res.resolved.xhs.title, 'JSON 标题');
  assert.deepEqual(res.resolved.bili.tags, ['B站专属', '标签B']);
  assert.deepEqual(res.resolved.xhs.tags, ['小红书专属']);
  assert.equal(res.resolved.bili.imagePosition, 'top');
});

test('parsePostFile reads and validates examples/sample-post.md', async () => {
  const parsed = await parsePostFile(SAMPLE_POST);
  const res = validatePost(parsed);
  assert.equal(res.ok, true, `Unexpected errors: ${res.errors.join('; ')}`);
  assert.equal(res.resolved.bili.images.length, 1);
  assert.equal(res.resolved.xhs.images.length, 1);
});

test('countVisualChars counts emoji as 1 visual char and autoTrim preserves surrogate pairs', () => {
  assert.equal(countVisualChars('😂'), 1);
  assert.equal(countVisualChars('测试😂标题'), 5);

  const title21 = '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸😂'; // 21 visual chars, 22 UTF-16 code units
  assert.equal(countVisualChars(title21), 21);

  const parsedXhsOver = parsePostContent(
    JSON.stringify({
      title: title21,
      images: [SAMPLE_COVER],
      body: '有效正文内容'
    }),
    { format: 'json', baseDir: REPO_ROOT }
  );

  const failXhs = validatePost(parsedXhsOver, { platforms: ['xiaohongshu'] });
  assert.equal(failXhs.ok, false);
  assert.ok(failXhs.errors.some((e) => e.includes('20')));

  const trimXhs = validatePost(parsedXhsOver, { platforms: ['xiaohongshu'], autoTrim: true });
  assert.equal(trimXhs.ok, true);
  assert.equal(countVisualChars(trimXhs.resolved.xhs.title), 20);
  assert.ok(trimXhs.warnings.length > 0);

  // Put emoji right at boundary (19 chars + 😂 = 20, or 19 chars + 😂 + extra = 21 -> trimmed to 20 ends with 😂 intact)
  const boundaryTitle = '1234567890123456789😂超';
  const parsedBoundary = parsePostContent(
    JSON.stringify({ title: boundaryTitle, images: [SAMPLE_COVER], body: '正文' }),
    { format: 'json', baseDir: REPO_ROOT }
  );
  const trimBoundary = validatePost(parsedBoundary, { platforms: ['xiaohongshu'], autoTrim: true });
  assert.equal(trimBoundary.ok, true);
  assert.equal(trimBoundary.resolved.xhs.title, '1234567890123456789😂');

  // Bilibili > 30 visual chars
  const title31 = '123456789012345678901234567890😂';
  assert.equal(countVisualChars(title31), 31);
  const parsedBiliOver = parsePostContent(
    JSON.stringify({ title: title31, images: [SAMPLE_COVER], body: '正文' }),
    { format: 'json', baseDir: REPO_ROOT }
  );
  const failBili = validatePost(parsedBiliOver, { platforms: ['bilibili'] });
  assert.equal(failBili.ok, false);
  assert.ok(failBili.errors.some((e) => e.includes('30')));

  const trimBili = validatePost(parsedBiliOver, { platforms: ['bilibili'], autoTrim: true });
  assert.equal(trimBili.ok, true);
  assert.equal(countVisualChars(trimBili.resolved.bili.title), 30);
  assert.ok(trimBili.warnings.length > 0);
});

test('validatePost rejects empty body, bad image paths, bad extensions, XHS image count limits, and oversized images', () => {
  // 1. Missing/empty body
  const noBody = parsePostContent(
    JSON.stringify({ title: '有效标题', images: [SAMPLE_COVER], body: '   \n\n  ' }),
    { format: 'json', baseDir: REPO_ROOT }
  );
  assert.equal(validatePost(noBody).ok, false);

  // 2. Non-existent image file
  const missingImg = parsePostContent(
    JSON.stringify({ title: '有效标题', images: ['./does-not-exist.png'], body: '正文' }),
    { format: 'json', baseDir: REPO_ROOT }
  );
  assert.equal(validatePost(missingImg).ok, false);

  // 3. Unsupported extensions (.gif, .exe)
  for (const ext of ['anim.gif', 'payload.exe']) {
    const badExt = parsePostContent(
      JSON.stringify({ title: '有效标题', images: [`./${ext}`], body: '正文' }),
      { format: 'json', baseDir: REPO_ROOT }
    );
    const res = validatePost(badExt, {
      statFile: () => ({ size: 1024 })
    });
    assert.equal(res.ok, false, `Expected ${ext} to be rejected`);
  }

  // 4. XHS with 0 images or >18 images
  const xhsZeroImgs = parsePostContent(
    JSON.stringify({ title: '有效标题', images: [], body: '正文' }),
    { format: 'json', baseDir: REPO_ROOT }
  );
  assert.equal(validatePost(xhsZeroImgs, { platforms: ['xiaohongshu'] }).ok, false);
  // Bilibili with 0 images should be allowed
  assert.equal(validatePost(xhsZeroImgs, { platforms: ['bilibili'] }).ok, true);

  const nineteenImgs = Array.from({ length: 19 }, () => SAMPLE_COVER);
  const xhsTooMany = parsePostContent(
    JSON.stringify({ title: '有效标题', images: nineteenImgs, body: '正文' }),
    { format: 'json', baseDir: REPO_ROOT }
  );
  assert.equal(validatePost(xhsTooMany, { platforms: ['xiaohongshu'] }).ok, false);

  // 5. Oversized images (>20MB Bilibili, >32MB Xiaohongshu)
  const validPost = parsePostContent(
    JSON.stringify({ title: '有效标题', images: [SAMPLE_COVER], body: '正文' }),
    { format: 'json', baseDir: REPO_ROOT }
  );
  const over20MB = validatePost(validPost, {
    platforms: ['bilibili'],
    statFile: () => ({ size: 20 * 1024 * 1024 + 1 })
  });
  assert.equal(over20MB.ok, false);

  const exact20MB = validatePost(validPost, {
    platforms: ['bilibili'],
    statFile: () => ({ size: 20 * 1024 * 1024 })
  });
  assert.equal(exact20MB.ok, true);

  const between20And32MBForXhs = validatePost(validPost, {
    platforms: ['xiaohongshu'],
    statFile: () => ({ size: 25 * 1024 * 1024 })
  });
  assert.equal(between20And32MBForXhs.ok, true);

  const over32MBForXhs = validatePost(validPost, {
    platforms: ['xiaohongshu'],
    statFile: () => ({ size: 32 * 1024 * 1024 + 1 })
  });
  assert.equal(over32MBForXhs.ok, false);
});

test('normalizeBodyToPlainText strips inline code backticks and preserves paragraphs', () => {
  const input = '### 小节\r\n\r\n使用 `npm test` 运行测试。\r\n\r\n\r\n第二段 **加粗** 与 *斜体*。';
  assert.equal(normalizeBodyToPlainText(input), '小节\n\n使用 npm test 运行测试。\n\n第二段 加粗 与 斜体。');
});
