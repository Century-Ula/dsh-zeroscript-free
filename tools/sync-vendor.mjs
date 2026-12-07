#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * tools/sync-vendor.mjs — reproduce `vendor/zeroscript-free` from the official
 * ZeroScript Free release zip, using nothing but Node's standard library.
 *
 * Why a hand-written unzip: the release workflow has to work on a Windows box
 * with no `unzip`, no `tar`, no Python package and no npm dependency to install.
 * A zip reader is ~80 lines (EOCD -> central directory -> inflateRawSync), so the
 * tool stays zero-dependency and runs before `npm install` ever could.
 *
 * What it does, in order:
 *   1. reuses `.zs-cache/<asset>` when its sha256 already matches (fast path),
 *      otherwise downloads it from GitHub Releases with 3 attempts, following
 *      redirects, hashing while streaming;
 *   2. refuses to continue if the sha256 or byte count differs, printing the
 *      actual value so a changed upstream zip is obvious rather than silent;
 *   3. extracts with the exclusion list, into a staging folder;
 *   4. swaps the staging folder in with renames (no half-written vendor tree),
 *      keeping the previous copy until the swap succeeded;
 *   5. rewrites `vendor/VERSION.json`.
 *
 * Re-running it is safe: unchanged input means unchanged output, and an
 * already-current tree short-circuits unless `--force` is passed.
 *
 * Usage:
 *   node tools/sync-vendor.mjs [--force] [--url <zip-url>] [--zip <local-zip>]
 *                              [--tag v1.9.2] [--cache <dir>] [--quiet]
 */

import { createHash } from 'node:crypto';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { request } from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

// ------------------------------------------------------------------ constants

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR_DIR = path.join(PROJECT_ROOT, 'vendor', 'zeroscript-free');
const VENDOR_PARENT = path.join(PROJECT_ROOT, 'vendor');
const VERSION_FILE = path.join(VENDOR_PARENT, 'VERSION.json');
const DEFAULT_CACHE_DIR = path.resolve(PROJECT_ROOT, '..', '.zs-cache');

/** The release this plugin is pinned to. Change these three together. */
const DEFAULT_TAG = 'v1.9.2';
const DEFAULT_ASSET = 'ZeroScript-Free-v1.9.2.zip';
const DEFAULT_SHA256 = 'c8a3da7bdb2123626d4ce7c018a750c234b058263a47dbf4ff5dfd7ed129208a';
const DEFAULT_BYTES = 1506677;
const RELEASE_REPO = 'sebattfg/ZeroScript-Free';

/** Everything inside the zip root that must not be vendored. */
const EXCLUDE_DIRS = ['zeroscript-extension'];
const EXCLUDE_FILES = [
  'start.bat',
  'start_app.bat',
  'ZeroScript.vbs',
  'MacOS_Start.command',
  'assets/banner.png',
];

/** The zip wraps everything in one top-level folder; we strip it. */
const ZIP_ROOT = 'ZeroScript-Free/';

const DOWNLOAD_ATTEMPTS = 3;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const USER_AGENT = 'dsh-zeroscript-free/sync-vendor (Node.js)';

// ---------------------------------------------------------------------- utils

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(message, quiet = false) {
  if (!quiet) console.log(message);
}

function warn(message) {
  console.warn(message);
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** ISO-8601 with the machine's real UTC offset, e.g. 2026-11-28T18:42:00+08:00 */
function localIso(date = new Date()) {
  const pad = (n) => String(Math.abs(n)).padStart(2, '0');
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const hours = pad(Math.trunc(Math.abs(offset) / 60));
  const minutes = pad(Math.abs(offset) % 60);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${hours}:${minutes}`
  );
}

function parseArgs(argv) {
  const options = {
    force: false,
    quiet: false,
    tag: DEFAULT_TAG,
    url: null,
    zip: null,
    cacheDir: DEFAULT_CACHE_DIR,
    asset: DEFAULT_ASSET,
    sha256: DEFAULT_SHA256,
    bytes: DEFAULT_BYTES,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      i += 1;
      return value;
    };
    switch (arg) {
      case '--force':
        options.force = true;
        break;
      case '--quiet':
        options.quiet = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      case '--tag':
        options.tag = next();
        break;
      case '--url':
        options.url = next();
        break;
      case '--zip':
        options.zip = path.resolve(next());
        break;
      case '--cache':
        options.cacheDir = path.resolve(next());
        break;
      case '--sha256':
        options.sha256 = next().trim().toLowerCase();
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }

  if (!options.url) {
    options.url = `https://github.com/${RELEASE_REPO}/releases/download/${options.tag}/${options.asset}`;
  }
  return options;
}

const HELP = `sync-vendor — restore vendor/zeroscript-free from the official release zip

  node tools/sync-vendor.mjs [options]

  --force           re-extract even when the vendor tree already matches
  --url <url>       override the release download URL
  --zip <path>      use a local zip instead of downloading
  --cache <dir>     cache folder (default: ../.zs-cache next to the plugin)
  --tag <tag>       release tag (default: ${DEFAULT_TAG})
  --sha256 <hex>    expected sha256 of the zip
  --quiet           only report errors
`;

// ------------------------------------------------------------- https download

/** One HTTP GET, following redirects. Resolves to the response stream. */
function httpsGet(url, { timeoutMs, redirectsLeft = 6 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };

    const req = request(
      url,
      {
        method: 'GET',
        headers: { 'user-agent': USER_AGENT, accept: 'application/octet-stream' },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode || 0;
        const location = res.headers.location;

        if (status >= 300 && status < 400 && location) {
          res.resume();
          if (redirectsLeft <= 0) {
            done(reject, new Error(`too many redirects while fetching ${url}`));
            return;
          }
          const nextUrl = new URL(location, url).toString();
          httpsGet(nextUrl, { timeoutMs, redirectsLeft: redirectsLeft - 1 }).then(
            (stream) => done(resolve, stream),
            (error) => done(reject, error),
          );
          return;
        }

        if (status !== 200) {
          res.resume();
          done(reject, new Error(`HTTP ${status} ${res.statusMessage || ''} for ${url}`.trim()));
          return;
        }

        done(resolve, res);
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error(`request timed out after ${timeoutMs} ms: ${url}`));
    });
    req.on('error', (error) => done(reject, error));
    req.end();
  });
}

/**
 * Stream one URL into `dest`, hashing as it goes.
 * @returns {Promise<{sha256:string, bytes:number}>}
 */
async function streamToFile(url, dest, { timeoutMs }) {
  const hash = createHash('sha256');
  let bytes = 0;

  const response = await httpsGet(url, { timeoutMs });
  await new Promise((resolve, reject) => {
    const out = createWriteStream(dest);
    response.on('data', (chunk) => {
      hash.update(chunk);
      bytes += chunk.length;
    });
    response.on('error', reject);
    out.on('error', reject);
    out.on('finish', resolve);
    response.pipe(out);
  });

  return { sha256: hash.digest('hex'), bytes };
}

/**
 * Download `url` to `dest` with retries, failing loudly on a checksum mismatch.
 */
async function downloadVerified(url, dest, expected, { quiet }) {
  let lastError = null;
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
    const part = `${dest}.part`;
    try {
      log(`  attempt ${attempt}/${DOWNLOAD_ATTEMPTS}: GET ${url}`, quiet);
      const { sha256, bytes } = await streamToFile(url, part, { timeoutMs: DOWNLOAD_TIMEOUT_MS });

      if (expected.bytes && bytes !== expected.bytes) {
        throw new Error(`byte count mismatch: expected ${expected.bytes}, got ${bytes}`);
      }
      if (expected.sha256 && sha256 !== expected.sha256) {
        throw new Error(`sha256 mismatch: expected ${expected.sha256}, got ${sha256}`);
      }

      renameSync(part, dest);
      log(`  downloaded ${bytes} bytes, sha256 ${sha256}`, quiet);
      return { sha256, bytes, attempts: attempt };
    } catch (error) {
      lastError = error;
      rmSync(part, { force: true });
      warn(`  download attempt ${attempt} failed: ${error?.message ?? error}`);
      if (attempt < DOWNLOAD_ATTEMPTS) await sleep(500 * attempt);
    }
  }
  // A TLS trust failure is not a flaky network: retrying cannot fix it, and on a
  // corporate/AV host it is the usual reason "download" never works. Say what to
  // do instead of leaving a bare certificate string.
  const detail = String(lastError?.message ?? lastError);
  const hint = /certificate|CERT_|self.signed|UNABLE_TO_VERIFY/i.test(detail)
    ? ' TLS trust failure — this host does not accept the release host\'s chain. ' +
      'Set NODE_EXTRA_CA_CERTS to the proxy root certificate, or download the zip ' +
      'manually and pass --zip <path> (the cache folder is also reused when present).'
    : ' Check the proxy/network and retry, or pass --zip <path> to work offline.';
  throw new Error(`could not download ${url}: ${detail}.${hint}`);
}

// ------------------------------------------------------------------ mini zip

const EOCD_SIG = 0x06054b50;
const CDH_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

function findEndOfCentralDirectory(buf) {
  const minSize = 22;
  const maxComment = 0xffff;
  const start = Math.max(0, buf.length - minSize - maxComment);
  for (let offset = buf.length - minSize; offset >= start; offset -= 1) {
    if (buf.readUInt32LE(offset) === EOCD_SIG) return offset;
  }
  return -1;
}

/**
 * Read the central directory.
 * @returns {Array<{name:string, method:number, compSize:number, uncompSize:number, localOffset:number}>}
 */
export function readZipEntries(buf) {
  const eocd = findEndOfCentralDirectory(buf);
  if (eocd < 0) throw new Error('not a zip archive: end-of-central-directory record not found');

  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset === 0xffffffff) {
    throw new Error('zip64 archives are not supported by this reader');
  }

  const entries = [];
  let cursor = cdOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== CDH_SIG) {
      throw new Error(`corrupt central directory: bad header signature at offset ${cursor}`);
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compSize = buf.readUInt32LE(cursor + 20);
    const uncompSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.toString('utf8', cursor + 46, cursor + 46 + nameLen);

    entries.push({ name, method, compSize, uncompSize, localOffset });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** Inflate (or copy) one entry's payload. */
export function readZipEntryData(buf, entry) {
  const lfh = entry.localOffset;
  if (lfh + 30 > buf.length || buf.readUInt32LE(lfh) !== LFH_SIG) {
    throw new Error(`corrupt local header for ${entry.name}`);
  }
  const nameLen = buf.readUInt16LE(lfh + 26);
  const extraLen = buf.readUInt16LE(lfh + 28);
  const dataStart = lfh + 30 + nameLen + extraLen;
  const raw = buf.subarray(dataStart, dataStart + entry.compSize);

  if (entry.method === 0) return Buffer.from(raw);
  if (entry.method === 8) {
    const inflated = inflateRawSync(raw);
    if (entry.uncompSize && inflated.length !== entry.uncompSize) {
      throw new Error(`size mismatch extracting ${entry.name}`);
    }
    return inflated;
  }
  throw new Error(`unsupported compression method ${entry.method} for ${entry.name}`);
}

// ------------------------------------------------------------------ extraction

/** Normalise a zip entry name to a safe archive-relative POSIX path. */
function relativeName(name) {
  const normalised = name.replace(/\\/g, '/');
  if (normalised.startsWith('/') || /^[A-Za-z]:/.test(normalised)) {
    throw new Error(`refusing absolute path inside the zip: ${name}`);
  }
  const segments = normalised.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.includes('..')) {
    throw new Error(`refusing path traversal inside the zip: ${name}`);
  }
  return segments.join('/');
}

/** Map the zip layout onto the files we want, applying the exclusion list. */
function planExtraction(entries) {
  const kept = [];
  const excludedDirCounts = new Map();
  const excludedFiles = new Set();
  let zipRootSeen = false;

  for (const entry of entries) {
    const name = entry.name.replace(/\\/g, '/');
    if (name.startsWith('__MACOSX/')) continue;
    if (!name.startsWith(ZIP_ROOT)) {
      throw new Error(`unexpected zip layout: "${name}" is outside ${ZIP_ROOT}`);
    }
    zipRootSeen = true;

    const rel = relativeName(name.slice(ZIP_ROOT.length));
    if (rel === '') continue; // the root folder row itself

    const isDirectory = name.endsWith('/');
    let skip = null;
    for (const dir of EXCLUDE_DIRS) {
      if (rel === dir || rel.startsWith(`${dir}/`)) {
        skip = { kind: 'dir', dir };
        break;
      }
    }
    if (!skip && EXCLUDE_FILES.includes(rel)) skip = { kind: 'file', rel };

    if (skip?.kind === 'dir') {
      if (!isDirectory) {
        excludedDirCounts.set(skip.dir, (excludedDirCounts.get(skip.dir) || 0) + 1);
      }
      continue;
    }
    if (skip?.kind === 'file') {
      excludedFiles.add(skip.rel);
      continue;
    }

    if (isDirectory) continue;
    kept.push({ rel, entry });
  }

  if (!zipRootSeen) {
    throw new Error(`the zip does not contain the expected "${ZIP_ROOT}" folder`);
  }

  kept.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return { kept, excludedDirCounts, excludedFiles, zipRootSeen };
}

/** Extract the planned entries into `targetDir`. Returns the files written. */
function extractTo(targetDir, kept, buf, quiet) {
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });

  const written = [];
  for (const { rel, entry } of kept) {
    const absolute = path.join(targetDir, ...rel.split('/'));
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, readZipEntryData(buf, entry));
    written.push(rel);
  }
  log(`  wrote ${written.length} file(s) to ${path.relative(PROJECT_ROOT, targetDir)}`, quiet);
  return written;
}

/** Replace `dest` with `staging` using renames, keeping a rollback copy. */
function swapIn(staging, dest) {
  const backup = `${dest}.old-${process.pid}`;
  rmSync(backup, { recursive: true, force: true });

  const hadPrevious = existsSync(dest);
  if (hadPrevious) renameSync(dest, backup);
  try {
    renameSync(staging, dest);
  } catch (error) {
    if (hadPrevious) {
      try {
        renameSync(backup, dest);
      } catch {
        warn(`  could not restore the previous vendor tree; it is at ${backup}`);
      }
    }
    throw error;
  }
  if (hadPrevious) rmSync(backup, { recursive: true, force: true });
}

// ------------------------------------------------------------------- version

function writeVersionFile({ tag, asset, sha256, bytes, zipEntries, fileCount, kept, excludedDirs, excludedFiles }) {
  const excluded = [];
  for (const dir of EXCLUDE_DIRS) {
    const files = excludedDirs.get(dir);
    if (files === undefined) continue;
    // A directory row with no files still deserves a row, but `files: 0` would
    // read as "matched nothing"; only emit a count when we actually counted.
    excluded.push(files > 0 ? { path: `${dir}/`, type: 'dir', files } : { path: `${dir}/`, type: 'dir' });
  }
  for (const file of EXCLUDE_FILES) {
    if (excludedFiles.has(file)) excluded.push({ path: file, type: 'file' });
  }

  const meta = {
    tag,
    asset,
    sha256,
    bytes,
    fetchedAt: localIso(),
    root: 'vendor/zeroscript-free',
    zipEntries,
    fileCount,
    files: undefined,
    excluded,
  };
  delete meta.files;

  mkdirSync(VENDOR_PARENT, { recursive: true });
  writeFileSync(VERSION_FILE, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  return { meta, kept };
}

/** Does the tree on disk already match what VERSION.json claims? */
function vendorLooksCurrent(expected) {
  try {
    const meta = JSON.parse(readFileSync(VERSION_FILE, 'utf8'));
    if (meta.sha256 !== expected.sha256) return false;
    if (!existsSync(VENDOR_DIR)) return false;
    let files = 0;
    const walk = (dir) => {
      for (const row of readdirSync(dir, { withFileTypes: true })) {
        const absolute = path.join(dir, row.name);
        if (row.isDirectory()) walk(absolute);
        else files += 1;
      }
    };
    walk(VENDOR_DIR);
    return files === meta.fileCount;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------- main

export async function syncVendor(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(HELP);
    return { ok: true, help: true };
  }
  const { quiet } = options;

  log(`sync-vendor: tag=${options.tag} asset=${options.asset}`, quiet);
  log(`  vendor target: ${VENDOR_DIR}`, quiet);

  if (!options.force && vendorLooksCurrent(options)) {
    log('  vendor tree already matches vendor/VERSION.json — nothing to do (use --force to re-extract)', quiet);
    return { ok: true, upToDate: true };
  }

  // 1. make sure a verified zip exists locally
  mkdirSync(options.cacheDir, { recursive: true });
  let zipPath = options.zip;
  let source;

  if (zipPath) {
    if (!existsSync(zipPath)) throw new Error(`--zip does not exist: ${zipPath}`);
    const sha256 = sha256File(zipPath);
    const bytes = statSync(zipPath).size;
    if (options.sha256 && sha256 !== options.sha256) {
      throw new Error(`sha256 mismatch for ${zipPath}: expected ${options.sha256}, got ${sha256}`);
    }
    log(`  using local zip ${zipPath} (${bytes} bytes, sha256 ${sha256})`, quiet);
    source = { sha256, bytes, attempts: 0 };
  } else {
    zipPath = path.join(options.cacheDir, options.asset);
    if (existsSync(zipPath)) {
      const sha256 = sha256File(zipPath);
      const bytes = statSync(zipPath).size;
      if (sha256 === options.sha256 && bytes === options.bytes) {
        log(`  cache hit: ${zipPath} (${bytes} bytes, sha256 ${sha256})`, quiet);
        source = { sha256, bytes, attempts: 0 };
      } else {
        warn(`  cached zip does not match the expected checksum (got ${sha256}); re-downloading`);
        rmSync(zipPath, { force: true });
      }
    }
    if (!source) {
      log(`  downloading ${options.url}`, quiet);
      source = await downloadVerified(options.url, zipPath, options, { quiet });
    }
  }

  // 2. read the archive
  const buf = readFileSync(zipPath);
  const entries = readZipEntries(buf);
  log(`  zip contains ${entries.length} entr(y|ies)`, quiet);

  const { kept, excludedDirCounts, excludedFiles } = planExtraction(entries);
  log(
    `  keeping ${kept.length} file(s); excluding ${[...excludedDirCounts.values()].reduce((a, b) => a + b, 0) + excludedFiles.size} file(s)`,
    quiet,
  );

  // 3. extract into staging INSIDE vendor/, so the swap is a same-volume rename
  const staging = path.join(VENDOR_PARENT, `.staging-${process.pid}`);
  try {
    extractTo(staging, kept, buf, quiet);
    // 4. swap in
    swapIn(staging, VENDOR_DIR);
    log('  swapped the staging tree in', quiet);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }

  // 5. rewrite VERSION.json
  const { meta } = writeVersionFile({
    tag: options.tag,
    asset: options.asset,
    sha256: source.sha256,
    bytes: source.bytes,
    zipEntries: entries.length,
    fileCount: kept.length,
    kept,
    excludedDirs: excludedDirCounts,
    excludedFiles,
  });
  log(`  wrote ${path.relative(PROJECT_ROOT, VERSION_FILE)}`, quiet);

  return { ok: true, meta, zipPath, zipEntries: entries.length, fileCount: kept.length };
}

const isEntryPoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntryPoint) {
  syncVendor()
    .then((result) => {
      if (result?.help) return;
      if (result.upToDate) return;
      console.log(
        `\ndone: ${result.fileCount} file(s) in vendor/zeroscript-free, ` +
          `${result.zipEntries} zip entries, sha256 ${result.meta.sha256}`,
      );
    })
    .catch((error) => {
      console.error(`\nsync-vendor failed: ${error?.message ?? error}`);
      process.exitCode = 1;
    });
}
