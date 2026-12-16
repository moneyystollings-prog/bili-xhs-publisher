import fs from 'node:fs';
import path from 'node:path';
import { countVisualChars, normalizeTags, truncateVisualChars } from './post-parser.mjs';

export const ALLOWED_IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
export const SUPPORTED_PLATFORMS = new Set(['bilibili', 'xiaohongshu']);

export const BILI_MAX_TITLE_CHARS = 30;
export const BILI_MAX_IMAGE_BYTES = 20 * 1024 * 1024;

export const XHS_MAX_TITLE_CHARS = 20;
export const XHS_MIN_IMAGES = 1;
export const XHS_MAX_IMAGES = 18;
export const XHS_MAX_IMAGE_BYTES = 32 * 1024 * 1024;

function defaultStatFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? { size: stat.size } : null;
  } catch {
    return null;
  }
}

function validateTitle({ label, title, maxChars, autoTrim, errors, warnings }) {
  if (!title) {
    errors.push(`${label} title is required.`);
    return '';
  }

  const len = countVisualChars(title);
  if (len <= maxChars) {
    return title;
  }

  if (autoTrim) {
    const trimmed = truncateVisualChars(title, maxChars);
    warnings.push(`${label} title exceeded ${maxChars} visual chars (${len}) and was auto-trimmed to "${trimmed}".`);
    return trimmed;
  }

  errors.push(`${label} title exceeds ${maxChars} visual chars (got ${len}).`);
  return title;
}

/**
 * Run pre-flight validation on a parsed post and return resolved platform payloads.
 */
export function validatePost(post, options = {}) {
  const {
    platforms: overridePlatforms,
    autoTrim = false,
    statFile = defaultStatFile
  } = options;

  const errors = [];
  const warnings = [];

  const rawPlatforms = overridePlatforms ?? post?.platforms ?? ['bilibili', 'xiaohongshu'];
  const activePlatforms = [];
  const seenPlatforms = new Set();
  for (const item of Array.isArray(rawPlatforms) ? rawPlatforms : [rawPlatforms]) {
    const p = String(item ?? '').trim().toLowerCase();
    if (!p || seenPlatforms.has(p)) continue;
    seenPlatforms.add(p);
    if (!SUPPORTED_PLATFORMS.has(p)) {
      errors.push(`Unsupported platform: "${p}". Expected "bilibili" or "xiaohongshu".`);
    } else {
      activePlatforms.push(p);
    }
  }

  if (activePlatforms.length === 0 && errors.length === 0) {
    errors.push('At least one target platform must be specified.');
  }

  const body = typeof post?.body === 'string' ? post.body.trim() : '';
  if (!body) {
    errors.push('Post body is required and must not be empty.');
  }

  const imagePosition = post?.bili_image_position ?? post?.biliImagePosition ?? 'bottom';
  if (imagePosition !== 'top' && imagePosition !== 'bottom') {
    errors.push(`Invalid bili_image_position "${imagePosition}". Expected "top" or "bottom".`);
  }

  const baseTitle = typeof post?.title === 'string' ? post.title.trim() : '';
  const rawBiliTitle = typeof (post?.bili_title ?? post?.biliTitle) === 'string'
    ? (post.bili_title ?? post.biliTitle).trim()
    : '';
  const rawXhsTitle = typeof (post?.xhs_title ?? post?.xhsTitle) === 'string'
    ? (post.xhs_title ?? post.xhsTitle).trim()
    : '';

  let biliTitle = rawBiliTitle || baseTitle;
  let xhsTitle = rawXhsTitle || baseTitle;

  const baseTags = normalizeTags(post?.tags) ?? [];
  const rawBiliTags = post?.bili_tags ?? post?.biliTags;
  const rawXhsTags = post?.xhs_tags ?? post?.xhsTags;
  const biliTags = rawBiliTags !== undefined ? (normalizeTags(rawBiliTags) ?? []) : [...baseTags];
  const xhsTags = rawXhsTags !== undefined ? (normalizeTags(rawXhsTags) ?? []) : [...baseTags];

  const images = Array.isArray(post?.images)
    ? post.images.filter((p) => typeof p === 'string' && p.trim().length > 0)
    : [];

  // Inspect each image file once so shared errors aren't duplicated across platforms.
  const imageStats = new Map();
  for (const imgPath of images) {
    if (imageStats.has(imgPath)) continue;
    const ext = path.extname(imgPath).toLowerCase();
    if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
      errors.push(`Unsupported image extension "${ext || '(none)'}" for "${imgPath}". Allowed: .jpg, .jpeg, .png, .webp.`);
      imageStats.set(imgPath, null);
      continue;
    }

    const stat = statFile(imgPath);
    if (!stat || typeof stat.size !== 'number' || stat.size < 0) {
      errors.push(`Image file not found or unreadable: "${imgPath}".`);
      imageStats.set(imgPath, null);
      continue;
    }
    imageStats.set(imgPath, stat);
  }

  const hasBili = activePlatforms.includes('bilibili');
  const hasXhs = activePlatforms.includes('xiaohongshu');

  if (hasBili) {
    biliTitle = validateTitle({
      label: 'Bilibili',
      title: biliTitle,
      maxChars: BILI_MAX_TITLE_CHARS,
      autoTrim,
      errors,
      warnings
    });

    for (const imgPath of images) {
      const stat = imageStats.get(imgPath);
      if (stat && stat.size > BILI_MAX_IMAGE_BYTES) {
        errors.push(`Bilibili image "${imgPath}" exceeds 20 MB limit (${stat.size} bytes).`);
      }
    }
  }

  if (hasXhs) {
    xhsTitle = validateTitle({
      label: 'Xiaohongshu',
      title: xhsTitle,
      maxChars: XHS_MAX_TITLE_CHARS,
      autoTrim,
      errors,
      warnings
    });

    if (images.length < XHS_MIN_IMAGES) {
      errors.push('Xiaohongshu requires at least 1 image (0 provided).');
    } else if (images.length > XHS_MAX_IMAGES) {
      errors.push(`Xiaohongshu allows at most ${XHS_MAX_IMAGES} images (${images.length} provided).`);
    }

    for (const imgPath of images) {
      const stat = imageStats.get(imgPath);
      if (stat && stat.size > XHS_MAX_IMAGE_BYTES) {
        errors.push(`Xiaohongshu image "${imgPath}" exceeds 32 MB limit (${stat.size} bytes).`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    resolved: {
      platforms: activePlatforms,
      body,
      bili: {
        title: biliTitle,
        tags: biliTags,
        images: [...images],
        imagePosition
      },
      xhs: {
        title: xhsTitle,
        tags: xhsTags,
        images: [...images]
      }
    }
  };
}
