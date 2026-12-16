import fs from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * Count user-perceived visual characters (grapheme clusters) so emoji/surrogate pairs count as 1.
 */
export function countVisualChars(text) {
  if (text == null) return 0;
  const str = String(text);
  if (str.length === 0) return 0;
  let count = 0;
  for (const _ of GRAPHEME_SEGMENTER.segment(str)) {
    count += 1;
  }
  return count;
}

/**
 * Truncate text to at most maxChars visual characters without splitting surrogate pairs or graphemes.
 */
export function truncateVisualChars(text, maxChars) {
  if (text == null || maxChars <= 0) return '';
  const str = String(text);
  let result = '';
  let count = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(str)) {
    if (count >= maxChars) break;
    result += segment;
    count += 1;
  }
  return result;
}

/**
 * Strip leading `#`, trim whitespace, and deduplicate tags while preserving order.
 */
export function normalizeTags(rawTags) {
  if (rawTags === undefined || rawTags === null) return undefined;
  const list = Array.isArray(rawTags)
    ? rawTags
    : typeof rawTags === 'string'
      ? rawTags.split(/[,，\s]+/)
      : [];

  const seen = new Set();
  const normalized = [];
  for (const item of list) {
    if (item == null) continue;
    const cleaned = String(item).trim().replace(/^#+/, '').trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    normalized.push(cleaned);
  }
  return normalized;
}

/**
 * Strip common Markdown syntax into clean plain text while preserving paragraph breaks.
 */
export function normalizeBodyToPlainText(markdown) {
  if (markdown == null) return '';
  const normalized = String(markdown)
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');

  const lines = normalized.split('\n');
  const outLines = [];
  let inFence = false;

  for (const rawLine of lines) {
    if (/^\s*```/.test(rawLine)) {
      inFence = !inFence;
      continue;
    }

    if (inFence) {
      outLines.push(rawLine.replace(/[ \t]+$/, ''));
      continue;
    }

    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(rawLine)) {
      outLines.push('');
      continue;
    }

    let line = rawLine;
    // Strip blockquote markers (including nested) and ATX heading markers.
    line = line.replace(/^(?:\s*>\s?)+/, '');
    line = line.replace(/^\s{0,3}#{1,6}\s+/, '');

    // Strip inline Markdown formatting cleanly.
    line = line.replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1');
    line = line.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
    line = line.replace(/``([^`]+)``/g, '$1');
    line = line.replace(/`([^`]+)`/g, '$1');
    line = line.replace(/\*\*([^*\n]+)\*\*/g, '$1');
    line = line.replace(/__([^_\n]+)__/g, '$1');
    line = line.replace(/~~([^~\n]+)~~/g, '$1');
    line = line.replace(/(?<!\w)\*([^*\n]+)\*(?!\w)/g, '$1');
    line = line.replace(/(?<!\w)_([^_\n]+)_(?!\w)/g, '$1');

    outLines.push(line.replace(/[ \t]+$/, ''));
  }

  return outLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractFrontmatter(raw) {
  const cleaned = String(raw).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const match = cleaned.match(/^---\n([\s\S]*?)\n---(?:\n|$)/) || cleaned.match(/^---\n---(?:\n|$)/);
  if (!match) {
    return { meta: {}, rawBody: cleaned };
  }

  const yamlText = match[1] ?? '';
  const parsed = yamlText.trim() ? parseYaml(yamlText) : {};
  const meta = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  const rawBody = cleaned.slice(match[0].length);
  return { meta, rawBody };
}

function normalizeImages(rawImages, baseDir) {
  if (rawImages === undefined || rawImages === null) return [];
  const items = Array.isArray(rawImages) ? rawImages : [rawImages];
  const resolved = [];
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    resolved.push(path.isAbsolute(trimmed) ? trimmed : path.resolve(baseDir, trimmed));
  }
  return resolved;
}

function normalizePlatforms(rawPlatforms) {
  if (rawPlatforms === undefined || rawPlatforms === null) {
    return ['bilibili', 'xiaohongshu'];
  }
  const items = Array.isArray(rawPlatforms)
    ? rawPlatforms
    : typeof rawPlatforms === 'string'
      ? rawPlatforms.split(/[,，\s]+/)
      : [];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const p = String(item ?? '').trim().toLowerCase();
    if (!p || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

function stringOrEmpty(val) {
  return typeof val === 'string' ? val.trim() : val == null ? '' : String(val).trim();
}

/**
 * Parse raw Markdown (with optional YAML frontmatter) or JSON string into a normalized post object.
 */
export function parsePostContent(raw, options = {}) {
  if (typeof raw !== 'string') {
    throw new TypeError('Post content must be a string.');
  }

  const { format = 'md', baseDir = process.cwd() } = options;
  let meta;
  let rawBody;

  if (format === 'json') {
    const cleaned = raw.replace(/^\uFEFF/, '').trim();
    const parsed = JSON.parse(cleaned);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('JSON post content must be a JSON object.');
    }
    meta = parsed;
    rawBody = typeof parsed.body === 'string'
      ? parsed.body
      : typeof parsed.content === 'string'
        ? parsed.content
        : '';
  } else {
    ({ meta, rawBody } = extractFrontmatter(raw));
  }

  const rawPos = meta.bili_image_position ?? meta.biliImagePosition;
  const imagePosition = rawPos === undefined || rawPos === null || String(rawPos).trim() === ''
    ? 'bottom'
    : String(rawPos).trim().toLowerCase();

  const rawBiliTags = meta.bili_tags ?? meta.biliTags;
  const rawXhsTags = meta.xhs_tags ?? meta.xhsTags;

  return {
    title: stringOrEmpty(meta.title),
    bili_title: stringOrEmpty(meta.bili_title ?? meta.biliTitle),
    xhs_title: stringOrEmpty(meta.xhs_title ?? meta.xhsTitle),
    tags: normalizeTags(meta.tags) ?? [],
    bili_tags: rawBiliTags !== undefined ? (normalizeTags(rawBiliTags) ?? []) : undefined,
    xhs_tags: rawXhsTags !== undefined ? (normalizeTags(rawXhsTags) ?? []) : undefined,
    images: normalizeImages(meta.images, baseDir),
    bili_image_position: imagePosition,
    platforms: normalizePlatforms(meta.platforms),
    body: normalizeBodyToPlainText(rawBody),
    rawBody,
    baseDir
  };
}

/**
 * Read and parse a Markdown or JSON post file from disk.
 */
export async function parsePostFile(filePath) {
  const absPath = path.resolve(filePath);
  const raw = await fs.readFile(absPath, 'utf8');
  const ext = path.extname(absPath).toLowerCase();
  const format = ext === '.json' ? 'json' : 'md';
  return parsePostContent(raw, { format, baseDir: path.dirname(absPath) });
}
