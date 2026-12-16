import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parsePostContent } from '../core/post-parser.mjs';
import { ALLOWED_IMAGE_EXTENSIONS, SUPPORTED_PLATFORMS, validatePost } from '../core/validator.mjs';
import { checkPlatformLogin, runPublish } from '../core/runner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const INDEX_HTML_PATH = path.join(__dirname, 'index.html');

export const DEFAULT_TMP_DIR = path.resolve(REPO_ROOT, 'tmp');
export const DEFAULT_PROFILE_DIR = path.resolve(REPO_ROOT, '.profiles', 'chrome');
export const DEFAULT_DEBUG_DIR = path.resolve(REPO_ROOT, 'debug');

const LOOPBACK_HOST = '127.0.0.1';
const MAX_BODY_BYTES = 35 * 1024 * 1024;
const TOKEN_PLACEHOLDER = '__SESSION_TOKEN__';
const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
}

function sendJson(res, statusCode, payload) {
  setSecurityHeaders(res);
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function sendHtml(res, statusCode, html) {
  setSecurityHeaders(res);
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'"
  );
  res.writeHead(statusCode, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

function isValidSessionToken(headerValue, expectedToken) {
  if (typeof headerValue !== 'string' || headerValue.length === 0) {
    return false;
  }
  const actualBuf = Buffer.from(headerValue, 'utf8');
  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function isAllowedHost(hostHeader, boundPort) {
  if (typeof hostHeader !== 'string' || hostHeader.trim().length === 0) {
    return false;
  }
  const raw = hostHeader.trim().toLowerCase();
  const match = raw.match(/^(127\.0\.0\.1|localhost)(?::(\d{1,5}))?$/);
  if (!match) {
    return false;
  }
  if (match[2] !== undefined) {
    const port = Number(match[2]);
    return Number.isInteger(port) && port === boundPort;
  }
  return true;
}

function isAllowedOrigin(originHeader, boundPort) {
  if (!originHeader) return true;
  try {
    const parsed = new URL(String(originHeader));
    if (parsed.protocol !== 'http:') return false;
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return false;
    const port = parsed.port ? Number(parsed.port) : 80;
    return port === boundPort;
  } catch {
    return false;
  }
}

async function readJsonBody(req, { allowEmpty = false } = {}) {
  const contentLengthRaw = req.headers['content-length'];
  if (contentLengthRaw !== undefined) {
    const declaredLength = Number(contentLengthRaw);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
      req.on('error', () => {});
      req.resume();
      throw new HttpError(413, 'Request body exceeds 35MB limit.');
    }
  }

  const chunks = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      req.on('error', () => {});
      req.resume();
      throw new HttpError(413, 'Request body exceeds 35MB limit.');
    }
    chunks.push(buf);
  }

  const rawText = Buffer.concat(chunks).toString('utf8').trim();
  if (!rawText) {
    if (allowEmpty) return {};
    throw new HttpError(400, 'Request body must be a JSON object.');
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new HttpError(400, 'Invalid JSON request body.');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'Request body must be a JSON object.');
  }

  return parsed;
}

function decodeImageUploads(rawImages) {
  if (rawImages === undefined || rawImages === null) {
    return [];
  }
  if (!Array.isArray(rawImages)) {
    throw new HttpError(400, 'Field "images" must be an array.');
  }

  const decoded = [];
  for (let i = 0; i < rawImages.length; i += 1) {
    const item = rawImages[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new HttpError(400, `Image #${i + 1} must be an object containing "name" and base64 "data".`);
    }

    const rawName = item.name ?? item.filename ?? '';
    const baseName = path.basename(String(rawName).trim());
    const ext = path.extname(baseName).toLowerCase();

    if (!baseName || !ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
      throw new HttpError(
        400,
        `Unsupported image extension "${ext || '(none)'}" for "${baseName || 'unnamed'}". Allowed: .jpg, .jpeg, .png, .webp.`
      );
    }

    const rawMime = item.type ?? item.mimeType;
    if (typeof rawMime === 'string' && rawMime.trim().length > 0) {
      const normalizedMime = rawMime.trim().toLowerCase();
      if (!ALLOWED_IMAGE_MIMES.has(normalizedMime)) {
        throw new HttpError(400, `Unsupported image MIME type "${normalizedMime}" for "${baseName}".`);
      }
    }

    const rawData = item.data ?? item.dataUrl ?? item.base64;
    if (typeof rawData !== 'string' || rawData.trim().length === 0) {
      throw new HttpError(400, `Image "${baseName}" is missing base64 data.`);
    }

    let b64Part = rawData.trim();
    if (b64Part.startsWith('data:')) {
      const match = b64Part.match(/^data:([^;,\s]+);base64,([\s\S]*)$/i);
      if (!match) {
        throw new HttpError(400, `Image "${baseName}" has an invalid base64 data URL.`);
      }
      const dataMime = match[1].trim().toLowerCase();
      if (!ALLOWED_IMAGE_MIMES.has(dataMime)) {
        throw new HttpError(400, `Unsupported image data URL MIME "${dataMime}" for "${baseName}".`);
      }
      b64Part = match[2];
    }

    const compactB64 = b64Part.replace(/\s+/g, '');
    if (compactB64.length === 0 || compactB64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compactB64)) {
      throw new HttpError(400, `Image "${baseName}" contains invalid base64 content.`);
    }

    const buffer = Buffer.from(compactB64, 'base64');
    if (buffer.length === 0) {
      throw new HttpError(400, `Image "${baseName}" decoded to 0 bytes.`);
    }

    const stem = path.basename(baseName, ext).replace(/[^a-zA-Z0-9._-]/g, '_') || 'image';
    const diskFileName = `${String(i + 1).padStart(2, '0')}-${stem}${ext}`;
    decoded.push({ diskFileName, buffer });
  }

  return decoded;
}

async function writeTempUploads(decodedImages, resolvedTmpDir) {
  if (decodedImages.length === 0) {
    return { requestDir: null, paths: [] };
  }

  await fs.mkdir(resolvedTmpDir, { recursive: true });
  const requestDir = await fs.mkdtemp(path.join(resolvedTmpDir, 'upload-'));
  const paths = [];

  try {
    for (const img of decodedImages) {
      const destPath = path.resolve(requestDir, img.diskFileName);
      if (!destPath.startsWith(requestDir + path.sep)) {
        throw new HttpError(400, 'Invalid temporary upload path.');
      }
      await fs.writeFile(destPath, img.buffer);
      paths.push(destPath);
    }
    return { requestDir, paths };
  } catch (err) {
    await fs.rm(requestDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

function normalizeTagsInput(rawTags) {
  if (rawTags === undefined || rawTags === null) {
    return undefined;
  }
  const parts = Array.isArray(rawTags)
    ? rawTags.flatMap((item) => (typeof item === 'string' ? item.split(/[,，;；\s]+/) : [item]))
    : typeof rawTags === 'string'
      ? rawTags.split(/[,，;；\s]+/)
      : [];
  return parts
    .map((item) => (item == null ? '' : String(item).trim()))
    .filter(Boolean);
}

function parseAndValidatePayload(bodyObj, tempImagePaths) {
  const postInput = {
    title: bodyObj.title ?? '',
    bili_title: bodyObj.bili_title ?? bodyObj.biliTitle ?? '',
    xhs_title: bodyObj.xhs_title ?? bodyObj.xhsTitle ?? '',
    tags: normalizeTagsInput(bodyObj.tags),
    bili_tags: normalizeTagsInput(bodyObj.bili_tags ?? bodyObj.biliTags),
    xhs_tags: normalizeTagsInput(bodyObj.xhs_tags ?? bodyObj.xhsTags),
    bili_image_position: bodyObj.bili_image_position ?? bodyObj.biliImagePosition ?? 'bottom',
    platforms: bodyObj.platforms,
    images: tempImagePaths,
    body: bodyObj.body ?? bodyObj.content ?? ''
  };

  const parsed = parsePostContent(JSON.stringify(postInput), { format: 'json', baseDir: REPO_ROOT });
  return validatePost(parsed, { autoTrim: Boolean(bodyObj.autoTrim) });
}

function normalizeCheckPlatforms(rawPlatforms) {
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
    if (!SUPPORTED_PLATFORMS.has(p)) {
      throw new HttpError(400, `Unsupported platform "${p}". Expected "bilibili" or "xiaohongshu".`);
    }
    seen.add(p);
    out.push(p);
  }
  if (out.length === 0) {
    throw new HttpError(400, 'At least one platform must be specified.');
  }
  return out;
}

/**
 * Start a loopback-only (127.0.0.1) HTTP Web UI server protected by a per-session CSRF token.
 */
export async function startUiServer({
  port = 3456,
  host: _ignoredHost,
  tmpDir = DEFAULT_TMP_DIR,
  profileDir = DEFAULT_PROFILE_DIR,
  debugDir = DEFAULT_DEBUG_DIR,
  runPublishFn = runPublish,
  checkLoginFn = checkPlatformLogin
} = {}) {
  const effectivePort = Number(port);
  if (!Number.isInteger(effectivePort) || effectivePort < 0 || effectivePort > 65535) {
    throw new RangeError(`Invalid UI port "${port}". Expected integer 0..65535.`);
  }

  const resolvedTmpDir = path.resolve(tmpDir);
  const resolvedProfileDir = path.resolve(profileDir);
  const resolvedDebugDir = path.resolve(debugDir);
  const token = crypto.randomBytes(32).toString('hex');

  const rawHtml = await fs.readFile(INDEX_HTML_PATH, 'utf8');
  const renderedHtml = rawHtml.replaceAll(TOKEN_PLACEHOLDER, token);

  let boundPort = effectivePort;

  const server = http.createServer(async (req, res) => {
    try {
      if (!isAllowedHost(req.headers.host, boundPort)) {
        sendJson(res, 403, { ok: false, error: 'Forbidden: disallowed Host header.' });
        return;
      }

      const requestUrl = new URL(req.url || '/', `http://${LOOPBACK_HOST}:${boundPort}`);
      const pathname = requestUrl.pathname;
      const method = (req.method || 'GET').toUpperCase();

      if (pathname === '/' && method === 'GET') {
        sendHtml(res, 200, renderedHtml);
        return;
      }

      if (pathname === '/api' || pathname.startsWith('/api/')) {
        if (
          !isValidSessionToken(req.headers['x-session-token'], token) ||
          !isAllowedOrigin(req.headers.origin, boundPort)
        ) {
          sendJson(res, 403, { ok: false, error: 'Forbidden: invalid or missing X-Session-Token.' });
          return;
        }

        if (method !== 'POST') {
          sendJson(res, 405, { ok: false, error: `Method ${method} not allowed.` });
          return;
        }

        if (pathname === '/api/validate') {
          const bodyObj = await readJsonBody(req);
          const decodedImages = decodeImageUploads(bodyObj.images);
          const { requestDir, paths } = await writeTempUploads(decodedImages, resolvedTmpDir);
          let responsePayload;
          try {
            const validation = parseAndValidatePayload(bodyObj, paths);
            responsePayload = {
              ok: validation.ok,
              errors: validation.errors,
              warnings: validation.warnings,
              resolved: validation.resolved
            };
          } finally {
            if (requestDir) {
              await fs.rm(requestDir, { recursive: true, force: true }).catch(() => {});
            }
          }
          sendJson(res, 200, responsePayload);
          return;
        }

        if (pathname === '/api/publish') {
          const bodyObj = await readJsonBody(req);
          const mode = bodyObj.mode === undefined ? 'prefill' : String(bodyObj.mode).trim().toLowerCase();
          if (mode !== 'prefill' && mode !== 'publish') {
            throw new HttpError(400, `Invalid mode "${mode}". Expected "prefill" or "publish".`);
          }

          const decodedImages = decodeImageUploads(bodyObj.images);
          const { requestDir, paths } = await writeTempUploads(decodedImages, resolvedTmpDir);
          let responseStatus = 200;
          let responsePayload;
          try {
            const validation = parseAndValidatePayload(bodyObj, paths);
            if (!validation.ok) {
              responseStatus = 400;
              responsePayload = {
                ok: false,
                errors: validation.errors,
                warnings: validation.warnings,
                resolved: validation.resolved
              };
            } else {
              const cdpUrl =
                typeof bodyObj.cdpUrl === 'string' && bodyObj.cdpUrl.trim().length > 0
                  ? bodyObj.cdpUrl.trim()
                  : undefined;

              const result = await runPublishFn({
                resolvedPost: validation.resolved,
                mode,
                cdpUrl,
                profileDir: resolvedProfileDir,
                debugDir: resolvedDebugDir,
                keepOpen: Boolean(bodyObj.keepOpen)
              });

              responseStatus = 200;
              responsePayload = {
                ok: Boolean(result?.ok),
                mode: result?.mode ?? mode,
                warnings: validation.warnings,
                results: Array.isArray(result?.results) ? result.results : [],
                totalDurationMs: result?.totalDurationMs ?? 0
              };
            }
          } finally {
            if (requestDir) {
              await fs.rm(requestDir, { recursive: true, force: true }).catch(() => {});
            }
          }
          sendJson(res, responseStatus, responsePayload);
          return;
        }

        if (pathname === '/api/check') {
          const bodyObj = await readJsonBody(req, { allowEmpty: true });
          const platforms = normalizeCheckPlatforms(bodyObj.platforms);
          const cdpUrl =
            typeof bodyObj.cdpUrl === 'string' && bodyObj.cdpUrl.trim().length > 0
              ? bodyObj.cdpUrl.trim()
              : undefined;
          const statuses = await checkLoginFn({
            platforms,
            cdpUrl,
            profileDir: resolvedProfileDir
          });
          sendJson(res, 200, { ok: true, statuses });
          return;
        }

        sendJson(res, 404, { ok: false, error: `Unknown API route "${pathname}".` });
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found.' });
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const statusCode = err instanceof HttpError ? err.statusCode : 500;
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, statusCode, { ok: false, error: message });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(effectivePort, LOOPBACK_HOST, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr !== 'object') {
    throw new Error('Failed to resolve bound UI server address.');
  }
  boundPort = addr.port;
  const url = `http://${LOOPBACK_HOST}:${boundPort}`;

  return {
    server,
    url,
    token,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    }
  };
}
