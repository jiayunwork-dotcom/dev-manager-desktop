#!/usr/bin/env node
'use strict';

/**
 * Source-map release pipeline for the webOS Dev Manager frontend.
 *
 * The shipped frontend in `dist/` (the directory Tauri embeds into the
 * installers via `build.frontendDist`) must never contain standalone source
 * maps or `sourceMappingURL` references. Source maps are still required for
 * Sentry symbolication, so every production build keeps an exact, byte-for-byte
 * diagnostic bundle (mapped assets + maps) outside `dist/` that the
 * `Upload Source Maps` CI step uploads.
 *
 * Windows ships two variants from one release version (`windows-x64` from the
 * pristine sources and `windows-x86` from the same tree with a shifted source
 * file). Each variant gets its own bundle keyed by `(release, variant)` so two
 * uploads under one release can never overwrite each other's diagnostics.
 *
 * The module is CommonJS so `scripts/ng-wrapper.js` can hook the existing
 * `npm run ng build` entry without adding a new one; `scripts/source-map-release.test.mjs`
 * exercises the receiver-side registry and the dual-variant scenario.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const REPO_ROOT = path.resolve(__dirname, '..');
const SOURCE_MAPS_ROOT = path.join(REPO_ROOT, 'release', 'sourcemaps');
const PACKAGES_ROOT = path.join(REPO_ROOT, 'release', 'packages');

const TEXT_ASSET_EXTENSIONS = new Set(['.html', '.htm', '.js', '.mjs', '.cjs', '.css']);
const MAP_SUFFIX = '.map';

// ---------------------------------------------------------------------------
// Text rewriting
// ---------------------------------------------------------------------------

/**
 * Builds a fresh directive matcher. A global regex is created per call so the
 * shared pattern's `lastIndex` can never leak between files.
 *
 * Matches both flavours of source-map directive that the Angular/esbuild
 * output contains:
 *   - JS line comments:      //# sourceMappingURL=main-HASH.js.map
 *                            //@ sourceMappingURL=data:application/json;...
 *   - CSS block comments:    /*# sourceMappingURL=styles-HASH.css.map *\/
 * The CSS directives for component styles are embedded inside JS template
 * literals, but the textual rewrite is identical: removing the comment text
 * cannot break the surrounding string.
 */
function sourceMappingDirectivePattern() {
  return /\/\/[#@][ \t]*sourceMappingURL=[^\r\n]*|\/\*[#@][ \t]*sourceMappingURL=[\s\S]*?\*\//g;
}

/**
 * Removes every sourceMappingURL directive from generated text.
 * @param {string} content
 * @return {{content: string, removed: number}}
 */
function stripMappingReferences(content) {
  let removed = 0;
  const cleaned = content.replace(sourceMappingDirectivePattern(), () => {
    removed += 1;
    return '';
  });
  return {content: cleaned, removed};
}

function containsMappingReference(content) {
  return /sourceMappingURL/i.test(content);
}

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------

function walkFiles(rootDir) {
  const files = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, {withFileTypes: true});
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        files.push(full);
      }
    }
  }
  return files.sort();
}

function toPosix(filePath) {
  return filePath.split(path.sep).join('/');
}

function relativePosix(baseDir, file) {
  return toPosix(path.relative(baseDir, file));
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * Immutable fingerprint of a frontend tree: sorted relative paths with byte
 * sizes and SHA-256 digests. Used to prove uploads / re-uploads never touch the
 * package-ready inputs.
 */
function snapshotTree(rootDir) {
  if (!fs.existsSync(rootDir)) {
    throw new Error(`Cannot snapshot missing directory: ${rootDir}`);
  }
  return walkFiles(rootDir)
      .map((file) => ({
        path: relativePosix(rootDir, file),
        bytes: fs.statSync(file).size,
        sha256: sha256File(file),
      }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function sameSnapshot(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

// ---------------------------------------------------------------------------
// Variant / release identity
// ---------------------------------------------------------------------------

/**
 * Canonicalises a Rust/Tauri architecture token to the labels used in the
 * release variant ids and in the Sentry `dist` tag emitted by `src/main.ts`.
 */
function canonicalArch(token) {
  const value = String(token || '').toLowerCase();
  if (['x86_64', 'amd64', 'x64'].includes(value)) return 'x64';
  if (['i686', 'i586', 'i386', 'ia32', 'x86'].includes(value)) return 'x86';
  if (['aarch64', 'arm64'].includes(value)) return 'arm64';
  if (['arm', 'armv7', 'armv7l', 'armhf'].includes(value)) return 'arm';
  if (value === 'universal' || value.includes('universal')) return 'universal';
  return value || 'unknown';
}

function canonicalPlatform(token) {
  const value = String(token || '').toLowerCase();
  if (value.includes('windows') || value === 'win32' || value === 'win') return 'windows';
  if (value.includes('linux')) return 'linux';
  if (value.includes('darwin') || value.includes('macos') || value === 'osx') return 'macos';
  if (value.includes('android')) return 'android';
  if (value.includes('ios') || value.includes('iphone') || value.includes('ipad')) return 'ios';
  return value || 'unknown';
}

function platformFromTriple(triple) {
  const value = String(triple || '').toLowerCase();
  if (value.includes('windows')) return 'windows';
  if (value.includes('linux')) return 'linux';
  if (value.includes('darwin') || value.includes('macos')) return 'macos';
  if (value.includes('android')) return 'android';
  if (value.includes('ios')) return 'ios';
  return '';
}

/**
 * Resolves the build variant for the current `ng build`.
 *
 * 1. `SOURCE_MAP_VARIANT` always wins (explicit CI / regression harness use).
 * 2. Tauri CLI 2.x exports `TAURI_ENV_TARGET_TRIPLE` (e.g.
 *    `i686-pc-windows-msvc`) to the beforeBuildCommand, so the two Windows
 *    arch builds automatically land in separate bundle directories.
 * 3. The older `TAURI_ENV_ARCH` / `TAURI_ENV_PLATFORM` hook variables.
 * 4. `default` for a plain local `npm run ng build`.
 */
function resolveVariant(env = process.env) {
  const explicit = env.SOURCE_MAP_VARIANT;
  if (explicit && explicit.trim()) return explicit.trim();

  const triple = env.TAURI_ENV_TARGET_TRIPLE;
  if (triple && triple.trim()) {
    const parts = triple.trim().split('-');
    const archToken = parts[0] || '';
    const platform = platformFromTriple(triple) || canonicalPlatform(parts[1] || '');
    return `${canonicalPlatform(platform)}-${canonicalArch(archToken)}`;
  }

  if (env.TAURI_ENV_ARCH || env.TAURI_ENV_PLATFORM) {
    return `${canonicalPlatform(env.TAURI_ENV_PLATFORM)}-${canonicalArch(env.TAURI_ENV_ARCH)}`;
  }

  return 'default';
}

/**
 * Release label recorded in the bundle manifest. CI passes the same value to
 * `sentry-cli -r`; locally `src/release.json` (written by the release workflow)
 * or package.json version is used as metadata only.
 */
function resolveRelease(env = process.env, repoRoot = REPO_ROOT) {
  if (env.SOURCE_MAP_RELEASE && env.SOURCE_MAP_RELEASE.trim()) {
    return env.SOURCE_MAP_RELEASE.trim();
  }
  try {
    const releaseInfo = JSON.parse(fs.readFileSync(path.join(repoRoot, 'src', 'release.json'), 'utf8'));
    if (releaseInfo.version) return String(releaseInfo.version);
  } catch {
    // release.json is optional / may be empty in a fresh checkout.
  }
  try {
    return String(require(path.join(repoRoot, 'package.json')).version || 'local');
  } catch {
    return 'local';
  }
}

// ---------------------------------------------------------------------------
// Frontend inspection / cleaning
// ---------------------------------------------------------------------------

/**
 * Scans a frontend tree for standalone maps and mapping directives.
 * @return {{clean: boolean, violations: Array<{code:string,path:string}>, files: Array}}
 */
function inspectFrontend(distDir) {
  if (!fs.existsSync(distDir) || !fs.statSync(distDir).isDirectory()) {
    throw new Error(`Frontend directory does not exist: ${distDir}`);
  }
  const violations = [];
  for (const file of walkFiles(distDir)) {
    const rel = relativePosix(distDir, file);
    if (file.endsWith(MAP_SUFFIX)) {
      violations.push({code: 'map-file', path: rel});
      continue;
    }
    const ext = path.extname(file).toLowerCase();
    if (TEXT_ASSET_EXTENSIONS.has(ext)) {
      const content = fs.readFileSync(file, 'utf8');
      if (containsMappingReference(content)) {
        violations.push({code: 'mapping-reference', path: rel});
      }
    }
  }
  return {clean: violations.length === 0, violations, files: snapshotTree(distDir)};
}

/**
 * Splits a finished Angular build into:
 *   - the clean package frontend left in `distDir` (no maps / directives),
 *   - a byte-faithful diagnostic bundle in `bundleDir` (as-built assets with
 *     directives plus every `.map`, plus `bundle.json` manifest),
 *   - an optional immutable snapshot of the clean package set under
 *     `release/packages/<variant>/frontend`.
 *
 * The bundle is created BEFORE rewriting `distDir`, so its JS/CSS and maps are
 * exactly what the original `sentry-cli sourcemaps upload dist` step used to
 * upload. Nothing here contacts Sentry or reads upload credentials, so a build
 * without upload configuration produces the same clean assets.
 *
 * @param {object} [options]
 * @return {object}
 */
function prepareFrontend(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || REPO_ROOT);
  const distDir = path.resolve(options.distDir || path.join(repoRoot, 'dist'));
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    throw new Error(`index.html is missing from ${distDir}; run the frontend build before preparing source maps`);
  }

  const env = options.env || process.env;
  const variant = options.variant || resolveVariant(env);
  const release = options.release || resolveRelease(env, repoRoot);
  const mapsRoot = path.resolve(options.mapsRoot || path.join(repoRoot, 'release', 'sourcemaps'));
  const bundleDir = path.resolve(options.bundleDir || path.join(mapsRoot, variant));
  const snapshotEnabled = options.snapshot !== false;
  const snapshotDir = path.resolve(
      options.snapshotDir || path.join(repoRoot, 'release', 'packages', variant, 'frontend'),
  );

  // 1. Preserve the exact as-built tree as the upload diagnostic bundle.
  fs.rmSync(bundleDir, {recursive: true, force: true});
  fs.mkdirSync(bundleDir, {recursive: true});
  const distFiles = walkFiles(distDir);
  const bundleFiles = [];
  for (const file of distFiles) {
    const rel = relativePosix(distDir, file);
    const target = path.join(bundleDir, rel);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.copyFileSync(file, target);
    bundleFiles.push({path: rel, bytes: fs.statSync(file).size, sha256: sha256File(file)});
  }

  // 2. Drop standalone maps from the package frontend.
  let removedMaps = 0;
  for (const file of distFiles) {
    if (file.endsWith(MAP_SUFFIX)) {
      fs.rmSync(file, {force: true});
      removedMaps += 1;
    }
  }

  // 3. Strip mapping addresses (including inline data-URI maps and the CSS
  //    directives embedded in JS chunks) from the shipped text assets.
  let strippedReferences = 0;
  for (const file of walkFiles(distDir)) {
    const ext = path.extname(file).toLowerCase();
    if (!TEXT_ASSET_EXTENSIONS.has(ext)) continue;
    const original = fs.readFileSync(file, 'utf8');
    const {content, removed} = stripMappingReferences(original);
    if (removed > 0) {
      fs.writeFileSync(file, content);
      strippedReferences += removed;
    }
  }

  // 4. Fail loudly rather than shipping a frontend that still carries maps.
  const inspection = inspectFrontend(distDir);
  if (!inspection.clean) {
    throw new Error(
        'Clean-frontend verification failed: ' + JSON.stringify(inspection.violations),
    );
  }

  // 5. Record the clean package set. Nothing in the upload path ever writes
  //    here, so its paths and bytes stay stable across uploads / re-uploads.
  let packageSnapshot = null;
  if (snapshotEnabled) {
    fs.rmSync(snapshotDir, {recursive: true, force: true});
    fs.mkdirSync(snapshotDir, {recursive: true});
    for (const entry of inspection.files) {
      const source = path.join(distDir, entry.path);
      const target = path.join(snapshotDir, entry.path);
      fs.mkdirSync(path.dirname(target), {recursive: true});
      fs.copyFileSync(source, target);
    }
    packageSnapshot = snapshotTree(snapshotDir);
  }

  const manifest = {
    schema: 1,
    kind: 'webos-dev-manager-sourcemap-bundle',
    release,
    variant,
    createdAt: new Date().toISOString(),
    distDir: toPosix(distDir),
    removedMaps,
    strippedReferences,
    files: bundleFiles,
  };
  fs.writeFileSync(path.join(bundleDir, 'bundle.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  return {
    manifest,
    variant,
    release,
    distDir,
    bundleDir,
    snapshotDir: snapshotEnabled ? snapshotDir : null,
    removedMaps,
    strippedReferences,
    cleanInspection: inspection,
    packageSnapshot,
  };
}

// ---------------------------------------------------------------------------
// Minimal source-map v3 consumer (VLQ) — zero runtime dependencies
// ---------------------------------------------------------------------------

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_INDEX = new Map([...BASE64_ALPHABET].map((char, index) => [char, index]));

function decodeVlqAt(text, position) {
  let result = 0;
  let shift = 0;
  let digit;
  let continuation;
  do {
    const char = text[position];
    if (char === undefined || !BASE64_INDEX.has(char)) {
      throw new Error(`Invalid VLQ character ${JSON.stringify(char)} at ${position}`);
    }
    digit = BASE64_INDEX.get(char);
    position += 1;
    continuation = digit & 32;
    result += (digit & 31) << shift;
    shift += 5;
  } while (continuation);
  const negative = (result & 1) === 1;
  result >>= 1;
  return [negative ? -result : result, position];
}

function encodeVlq(value) {
  let number = Math.abs(value) << 1;
  if (value < 0) number |= 1;
  let output = '';
  do {
    let digit = number & 31;
    number >>= 5;
    if (number > 0) digit |= 32;
    output += BASE64_ALPHABET[digit];
  } while (number > 0);
  return output;
}

/**
 * Parses the `mappings` section into per-generated-line segments with cumulative
 * coordinates. Per the source-map v3 convention the generated column restarts at
 * zero on every `;`-separated line, while the source index / original line /
 * original column / name deltas accumulate across the whole mappings stream
 * (a one-field segment only advances the generated column).
 */
function parseMappings(mappings) {
  let sourceIndex = 0;
  let originalLine = 0;
  let originalColumn = 0;
  let nameIndex = 0;

  return String(mappings || '').split(';').map((lineText) => {
    if (!lineText) return [];
    const segments = [];
    let position = 0;
    let generatedColumn = 0;

    while (position < lineText.length) {
      if (lineText[position] === ',') {
        position += 1;
        continue;
      }
      let delta;
      [delta, position] = decodeVlqAt(lineText, position);
      generatedColumn += delta;
      const segment = {generatedColumn};

      // A segment without source fields is a generated-only marker.
      if (position < lineText.length && lineText[position] !== ',') {
        [delta, position] = decodeVlqAt(lineText, position);
        sourceIndex += delta;
        segment.sourceIndex = sourceIndex;

        [delta, position] = decodeVlqAt(lineText, position);
        originalLine += delta;
        segment.originalLine = originalLine;

        [delta, position] = decodeVlqAt(lineText, position);
        originalColumn += delta;
        segment.originalColumn = originalColumn;

        if (position < lineText.length && lineText[position] !== ',') {
          [delta, position] = decodeVlqAt(lineText, position);
          nameIndex += delta;
          segment.nameIndex = nameIndex;
        }
      }
      segments.push(segment);
    }
    return segments;
  });
}

/**
 * Resolves a generated position to its original source location.
 *
 * Report coordinates are 1-based `line`/`column` (the shape used by the local
 * receiver's reports); source-map internals are 0-based, hence the column `-1`.
 *
 * @param {object} map parsed source map v3 JSON
 * @param {number} line 1-based generated line
 * @param {number} column 1-based generated column
 * @return {{source:string, line:number, column:number, name?:string, generated:{line:number,column:number}}|null}
 */
function resolveGeneratedPosition(map, line, column) {
  if (!map || !Number.isInteger(line) || !Number.isInteger(column) || line < 1 || column < 1) {
    return null;
  }
  if (!map.__parsedLines) {
    map.__parsedLines = parseMappings(map.mappings);
  }
  const lineSegments = map.__parsedLines[line - 1];
  if (!lineSegments || lineSegments.length === 0) return null;

  const queryColumn = column - 1;
  let chosen = null;
  for (const segment of lineSegments) {
    if (segment.generatedColumn <= queryColumn) {
      chosen = segment;
    } else {
      break;
    }
  }
  if (!chosen || chosen.sourceIndex === undefined) return null;
  const source = Array.isArray(map.sources) ? map.sources[chosen.sourceIndex] : undefined;
  if (source === undefined) return null;

  const resolved = {
    source,
    line: chosen.originalLine + 1,
    column: chosen.originalColumn + 1,
    generated: {line, column},
  };
  if (chosen.nameIndex !== undefined && Array.isArray(map.names)) {
    resolved.name = map.names[chosen.nameIndex];
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Local receiver double: persistent per-(release, variant) diagnostic store
// ---------------------------------------------------------------------------

function safeSegment(value) {
  return String(value).replace(/[^A-Za-z0-9._-]+/g, '_');
}

/**
 * A stand-in for the Sentry release-artifact receiver used by the regression
 * scenario. Uploads are persisted under `storeDir/releases/<release>/<variant>`
 * with an index, so materials can arrive in any order and be supplemented
 * later without rebuilding the installer inputs.
 */
class DiagnosticReceiver {
  constructor(storeDir) {
    this.storeDir = path.resolve(storeDir);
    fs.mkdirSync(this.storeDir, {recursive: true});
    this.indexPath = path.join(this.storeDir, 'index.json');
    this.index = fs.existsSync(this.indexPath)
        ? JSON.parse(fs.readFileSync(this.indexPath, 'utf8'))
        : {releases: {}};
    this.index.releases ||= {};
  }

  _saveIndex() {
    const temporary = `${this.indexPath}.tmp-${process.pid}`;
    fs.writeFileSync(temporary, `${JSON.stringify(this.index, null, 2)}\n`);
    fs.renameSync(temporary, this.indexPath);
  }

  /**
   * Receives one diagnostic bundle (the directory produced by
   * `prepareFrontend`). Ingesting a variant replaces only that variant's
   * materials; every other variant and the package trees are untouched.
   */
  ingestBundle({release, variant, bundleDir}) {
    if (!release || !variant) throw new Error('ingestBundle requires release and variant');
    const manifestPath = path.join(bundleDir, 'bundle.json');
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`Not a source-map bundle (missing bundle.json): ${bundleDir}`);
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (manifest.release !== release || manifest.variant !== variant) {
      throw new Error(
          `Bundle identity mismatch: manifest is ${manifest.release}/${manifest.variant}, ` +
          `ingest requested ${release}/${variant}`,
      );
    }

    const relativeDir = path.posix.join('releases', safeSegment(release), safeSegment(variant));
    const targetDir = path.join(this.storeDir, ...relativeDir.split('/'));
    fs.rmSync(targetDir, {recursive: true, force: true});
    fs.mkdirSync(path.dirname(targetDir), {recursive: true});
    fs.cpSync(bundleDir, targetDir, {recursive: true});

    this.index.releases[release] ||= {variants: {}};
    this.index.releases[release].variants[variant] = {
      release,
      variant,
      ingestedAt: new Date().toISOString(),
      dir: relativeDir,
      bundleFiles: Array.isArray(manifest.files) ? manifest.files.length : 0,
      removedMaps: manifest.removedMaps || 0,
    };
    this._saveIndex();
    return this.index.releases[release].variants[variant];
  }

  hasMaterials(release, variant) {
    return Boolean(this.index.releases?.[release]?.variants?.[variant]);
  }

  /**
   * Symbolicates one generated frame. Missing variant materials or a missing
   * map degrade to the generated position only — the other variant is
   * unaffected because lookup is strictly keyed by `(release, variant)`.
   */
  resolveFrame({release, variant, file, line, column}) {
    const frame = {file, line, column};
    const record = this.index.releases?.[release]?.variants?.[variant];
    if (!record) {
      return {status: 'generated-only', reason: 'missing-diagnostic-materials', release, variant, frame};
    }
    const bundleDir = path.join(this.storeDir, ...record.dir.split('/'));
    const base = path.basename(String(file).split('?')[0].split('#')[0]);
    const mapPath = path.join(bundleDir, `${base}.map`);
    if (!fs.existsSync(mapPath)) {
      return {status: 'generated-only', reason: 'source-map-not-found', release, variant, frame};
    }
    let map;
    try {
      map = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
    } catch (error) {
      return {status: 'generated-only', reason: `invalid-source-map: ${error.message}`, release, variant, frame};
    }
    const resolved = resolveGeneratedPosition(map, line, column);
    if (!resolved) {
      return {status: 'generated-only', reason: 'no-matching-mapping', release, variant, frame};
    }
    return {status: 'resolved', release, variant, ...resolved};
  }

  /**
   * @param {{release:string, dist?:string, variant?:string, stack:Array<{file:string,line:number,column:number}>}} report
   */
  resolveReport(report) {
    const variant = report.variant || report.dist;
    return (report.stack || []).map((frame) => this.resolveFrame({
      release: report.release,
      variant,
      file: frame.file,
      line: frame.line,
      column: frame.column,
    }));
  }
}

// ---------------------------------------------------------------------------
// CLI (used by CI / manual checks; no package.json entry is added)
// ---------------------------------------------------------------------------

function parseCliFlags(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const equal = arg.indexOf('=');
      if (equal >= 0) {
        flags[arg.slice(2, equal)] = arg.slice(equal + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return {flags, positional};
}

function runCli(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv;
  const {flags, positional} = parseCliFlags(rest);

  if (command === 'prepare') {
    const result = prepareFrontend({
      repoRoot: flags['repo-root'],
      distDir: flags.dist,
      variant: flags.variant,
      release: flags.release,
      mapsRoot: flags['maps-root'],
      bundleDir: flags['bundle-dir'],
      snapshotDir: flags['snapshot-dir'],
      snapshot: flags['no-snapshot'] !== true,
    });
    console.log(JSON.stringify({
      variant: result.variant,
      release: result.release,
      distDir: result.distDir,
      bundleDir: result.bundleDir,
      snapshotDir: result.snapshotDir,
      removedMaps: result.removedMaps,
      strippedReferences: result.strippedReferences,
    }, null, 2));
    return 0;
  }

  if (command === 'verify') {
    const distDir = path.resolve(positional[0] || path.join(REPO_ROOT, 'dist'));
    const inspection = inspectFrontend(distDir);
    console.log(JSON.stringify({clean: inspection.clean, violations: inspection.violations}, null, 2));
    return inspection.clean ? 0 : 1;
  }

  if (command === 'snapshot') {
    const target = path.resolve(positional[0] || path.join(REPO_ROOT, 'dist'));
    console.log(JSON.stringify(snapshotTree(target), null, 2));
    return 0;
  }

  console.error('Usage: node scripts/source-map-release.js <prepare|verify|snapshot> [options]');
  return 2;
}

if (require.main === module) {
  try {
    process.exitCode = runCli();
  } catch (error) {
    console.error(error && error.stack ? error.stack : String(error));
    process.exitCode = 1;
  }
}

module.exports = {
  REPO_ROOT,
  SOURCE_MAPS_ROOT,
  PACKAGES_ROOT,
  stripMappingReferences,
  containsMappingReference,
  walkFiles,
  relativePosix,
  sha256File,
  snapshotTree,
  sameSnapshot,
  canonicalArch,
  canonicalPlatform,
  resolveVariant,
  resolveRelease,
  inspectFrontend,
  prepareFrontend,
  encodeVlq,
  decodeVlqAt,
  parseMappings,
  resolveGeneratedPosition,
  DiagnosticReceiver,
  runCli,
};
