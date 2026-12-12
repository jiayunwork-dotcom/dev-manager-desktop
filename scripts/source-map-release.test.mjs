import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {afterEach, describe, it} from 'node:test';

// The pipeline is CommonJS; its default export is the module API.
import pipeline from './source-map-release.js';

const {
    stripMappingReferences,
    inspectFrontend,
    prepareFrontend,
    snapshotTree,
    sameSnapshot,
    resolveVariant,
    resolveGeneratedPosition,
    parseMappings,
    encodeVlq,
    DiagnosticReceiver,
} = pipeline;

const RELEASE = '1.99.21';
const X64 = 'windows-x64';
const X86 = 'windows-x86';
const HOME_SOURCE = `export class HomeComponent {
  openDevice() {
    return this.device;
  }
}
`;

let roots = [];
function newRoot(label) {
    const root = mkdtempSync(join(tmpdir(), `sourcemap-regression-${label}-`));
    roots.push(root);
    return root;
}
afterEach(() => {
    for (const root of roots) rmSync(root, {recursive: true, force: true});
    roots = [];
});

// ---------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------

/**
 * Encodes source-map `mappings` from absolute segment coordinates.
 * lines: array of generated lines; each line is an array of segments
 * [generatedColumn, sourceIndex, originalLine0Based, originalColumn0Based].
 * Generated-column deltas reset per line; source coordinate deltas accumulate
 * across the whole stream, exactly like a real source-map encoder.
 */
function encodeMappings(lines) {
  let sourceIndex = 0;
  let originalLine = 0;
  let originalColumn = 0;
  return lines.map((segments) => {
    let generatedColumn = 0;
    return segments.map(([gCol, sIdx, oLine, oCol]) => {
      const fields = [
        gCol - generatedColumn,
        sIdx - sourceIndex,
        oLine - originalLine,
        oCol - originalColumn,
      ].map(encodeVlq).join('');
      generatedColumn = gCol;
      sourceIndex = sIdx;
      originalLine = oLine;
      originalColumn = oCol;
      return fields;
    }).join(',');
  }).join(';');
}

function writeJson(file, value) {
    writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Creates one Windows variant's package-frontend tree — the exact shape the
 * Angular application builder leaves behind (entry HTML, entry scripts and
 * styles, lazy chunks, component CSS maps embedded via JS directives, icons).
 *
 * The two variants use the SAME generated file names and bytes for the
 * generated scripts (three leading blank source lines emit no JS), while the
 * main source map shifts every coordinate of the mutated source by +3 lines.
 */
function createVariantPackage(root, variant, blankLinesAtTop) {
    const pkgDir = join(root, 'packages', variant, 'frontend');
    mkdirSync(join(pkgDir, 'assets', 'icons'), {recursive: true});

    const mainJsName = 'main-5ATIYEW4.js';
    const polyfillsName = 'polyfills-4RR43EQJ.js';
    const stylesName = 'styles-USU3PKBP.css';
    const chunkName = 'chunk-lazy-B8GNHgl-.js';
    const componentCssMap = 'home.component-GX2TTNLO.css.map';

    writeFileSync(join(pkgDir, 'assets', 'icons', 'favicon.ico'), Buffer.from(`icon-${variant}`));
    writeFileSync(join(pkgDir, '3rdpartylicenses.txt'), 'licenses\n');

    writeFileSync(join(pkgDir, 'index.html'), `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <base href="/">
  <link rel="icon" type="image/x-icon" href="assets/icons/favicon.ico">
  <link rel="stylesheet" href="${stylesName}" media="print" onload="this.media='all'">
</head>
<body>
<app-root></app-root>
<script src="${polyfillsName}" type="module"></script>
<script src="${mainJsName}" type="module"></script>
</body>
</html>
`);

    writeFileSync(join(pkgDir, polyfillsName),
        `(function(){console.log('polyfills');})();\n//# sourceMappingURL=${polyfillsName}.map\n`);
    writeJson(join(pkgDir, `${polyfillsName}.map`), {
        version: 3,
        sources: ['src/polyfills.ts'],
        sourcesContent: ['console.log("polyfills");\n'],
        mappings: encodeMappings([
            [[0, 0, 0, 0]],
        ]),
    });

    writeFileSync(join(pkgDir, stylesName),
        `.nav{margin:0}.safe{padding-left:env(safe-area-inset-left,0)}\n/*# sourceMappingURL=${stylesName}.map */\n`);
    writeJson(join(pkgDir, `${stylesName}.map`), {
        version: 3,
        sources: ['src/styles.scss'],
        sourcesContent: ['.nav{margin:0}\n'],
        mappings: encodeMappings([
            [[0, 0, 0, 0]],
        ]),
    });

    writeFileSync(join(pkgDir, chunkName),
        `export function lazy(){return import('./main-5ATIYEW4.js')}\n//# sourceMappingURL=${chunkName}.map\n`);
    writeJson(join(pkgDir, `${chunkName}.map`), {
        version: 3,
        sources: ['src/app/lazy/lazy.component.ts'],
        sourcesContent: ['export function lazy() {}\n'],
        mappings: encodeMappings([
            [[0, 0, 0, 0]],
        ]),
    });

    // Component styles are bundled into the JS chunks; the builder still emits
    // a standalone CSS map and embeds its mapping directive inside the JS.
    writeJson(join(pkgDir, componentCssMap), {
        version: 3,
        sources: ['src/app/home/home.component.scss'],
        sourcesContent: ['.nav .nav-item{margin:5px}\n'],
        mappings: encodeMappings([
            [[0, 0, 0, 0]],
        ]),
    });

    const shifted = blankLinesAtTop > 0;
    const homeSourceContent = shifted ? '\n'.repeat(blankLinesAtTop) + HOME_SOURCE : HOME_SOURCE;
    // Shared generated frame: line 10 (1-based), column 12 (1-based). The
    // segment at 0-based column 11 maps into home.component.ts at source line
    // 42 (x64) or 45 (x86, three leading blank lines), column 7.
    const homeOriginalLine0Based = shifted ? 44 : 41;
    const tenLines = [
        `import './${polyfillsName}';`,
        'const v1 = 1;',
        'const v2 = 2;',
        'const v3 = 3;',
        'const v4 = 4;',
        'const v5 = 5;',
        'const navCss = `.nav{margin:5px}/*# sourceMappingURL=' + componentCssMap + ' */`;',
        'const v7 = 7;',
        'const v8 = 8;',
        `function homeHotspot(){return 42}//# sourceMappingURL=${mainJsName}.map`,
    ];
    writeFileSync(join(pkgDir, mainJsName), `${tenLines.join('\n')}\n`);
    writeJson(join(pkgDir, `${mainJsName}.map`), {
        version: 3,
        file: mainJsName,
        sources: ['src/main.ts', 'src/app/home/home.component.ts'],
        sourcesContent: ['platformBrowserDynamic().bootstrapModule(AppModule);\n', homeSourceContent],
        mappings: encodeMappings([
            // lines 1-9: empty
            [], [], [], [], [], [], [], [], [],
            // line 10: a segment at column 0 into main.ts, then the hotspot
            // segment at generated column 11 into the home component.
            [
                [0, 0, 0, 0],
                [11, 1, homeOriginalLine0Based, 6],
            ],
        ]),
    });

    return {
        pkgDir,
        mainJsName,
        frame: {file: `http://tauri.localhost/${mainJsName}`, line: 10, column: 12},
        expectedSource: 'src/app/home/home.component.ts',
        expectedLine: shifted ? 45 : 42,
        expectedColumn: 7,
    };
}

function prepareVariant(root, fixture) {
    const result = prepareFrontend({
        distDir: fixture.pkgDir,
        variant: fixture.variantId,
        release: RELEASE,
        mapsRoot: join(root, 'sourcemaps'),
        snapshot: false,
    });
    return result;
}

function createBothSets(label) {
    const root = newRoot(label);
    const x64 = {...createVariantPackage(root, X64, 0), variantId: X64};
    const x86 = {...createVariantPackage(root, X86, 3), variantId: X86};
    const bundles = {
        [X64]: prepareVariant(root, x64),
        [X86]: prepareVariant(root, x86),
    };
    return {root, x64, x86, bundles};
}

function reportFor(fixture, variant) {
    return {release: RELEASE, dist: variant, stack: [fixture.frame]};
}

// ---------------------------------------------------------------------------
// Directive stripping — the exact shapes emitted by the Angular builder
// ---------------------------------------------------------------------------

describe('sourceMappingURL stripping', () => {
    it('removes the trailing JS line directive appended after code', () => {
        const original = '...as z};//# sourceMappingURL=main-5ATIYEW4.js.map';
        const {content, removed} = stripMappingReferences(original);
        assert.equal(removed, 1);
        assert.equal(content, '...as z};');
        assert.equal(/sourceMappingURL/i.test(content), false);
    });

    it('removes the CSS block directive at the end of a stylesheet', () => {
        const original = '.safe{padding-left:env(safe-area-inset-left,0)}\n/*# sourceMappingURL=styles-USU3PKBP.css.map */\n';
        const {content, removed} = stripMappingReferences(original);
        assert.equal(removed, 1);
        assert.match(content, /\.safe\{padding-left/);
        assert.doesNotMatch(content, /sourceMappingURL/);
    });

    it('removes component CSS directives embedded inside JS template strings', () => {
        const original = "const css = `.nav{margin:5px}/*# sourceMappingURL=home.component-GX2TTNLO.css.map */`;";
        const {content, removed} = stripMappingReferences(original);
        assert.equal(removed, 1);
        assert.equal(content, 'const css = `.nav{margin:5px}`;');
        assert.match(content, /`;/);
    });

    it('removes inline data-URI maps from JS and CSS directives', () => {
        const js = 'var x=1;//@ sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozfQ==';
        const css = 'a{color:red}/*# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozfQ== */';
        assert.equal(stripMappingReferences(js).removed, 1);
        assert.equal(stripMappingReferences(css).removed, 1);
        assert.doesNotMatch(stripMappingReferences(js).content, /data:application\/json/);
        assert.doesNotMatch(stripMappingReferences(css).content, /data:application\/json/);
    });

    it('is idempotent and leaves unrelated text untouched', () => {
        const original = '//# sourceMappingURL=main.js.map\nconst answer = 42;\n';
        const once = stripMappingReferences(original).content;
        const twice = stripMappingReferences(once).content;
        assert.equal(once, twice);
        assert.match(twice, /const answer = 42;/);
    });
});

// ---------------------------------------------------------------------------
// Variant identity contract shared with the Tauri hook environment and the app
// ---------------------------------------------------------------------------

describe('variant resolution', () => {
    it('maps the two Windows Tauri target triples to x64 and x86 labels', () => {
        assert.equal(resolveVariant({TAURI_ENV_TARGET_TRIPLE: 'x86_64-pc-windows-msvc'}), 'windows-x64');
        assert.equal(resolveVariant({TAURI_ENV_TARGET_TRIPLE: 'i686-pc-windows-msvc'}), 'windows-x86');
        assert.equal(resolveVariant({TAURI_ENV_TARGET_TRIPLE: 'aarch64-unknown-linux-gnu'}), 'linux-arm64');
    });

    it('honours an explicit variant and falls back to default for a plain build', () => {
        assert.equal(resolveVariant({SOURCE_MAP_VARIANT: 'windows-x86', TAURI_ENV_TARGET_TRIPLE: 'x86_64-pc-windows-msvc'}), 'windows-x86');
        assert.equal(resolveVariant({}), 'default');
        assert.equal(resolveVariant({TAURI_ENV_ARCH: 'x86_64', TAURI_ENV_PLATFORM: 'windows'}), 'windows-x64');
    });
});

// ---------------------------------------------------------------------------
// VLQ source-map consumer
// ---------------------------------------------------------------------------

describe('source-map resolution', () => {
    it('decodes cumulative segment coordinates and picks the nearest segment', () => {
        const map = {
            version: 3,
            sources: ['src/a.ts', 'src/b.ts'],
            mappings: encodeMappings([
                [[0, 0, 0, 0], [10, 1, 5, 2], [20, 1, 7, 9]],
            ]),
        };
        const lines = parseMappings(map.mappings);
        assert.equal(lines[0].length, 3);
        const at11 = resolveGeneratedPosition(map, 1, 11); // 1-based col 11 -> 0-based 10
        assert.equal(at11.source, 'src/b.ts');
        assert.equal(at11.line, 6); // original line 5 (0-based) + 1
        assert.equal(at11.column, 3); // original col 2 + 1
        const at25 = resolveGeneratedPosition(map, 1, 25); // col 24 -> segment at 20
        assert.equal(at25.line, 8);
        assert.equal(at25.column, 10);
        const atStart = resolveGeneratedPosition(map, 1, 1); // 1-based col 1 -> 0-based 0
        assert.equal(atStart.source, 'src/a.ts');
        assert.equal(atStart.line, 1);
        assert.equal(atStart.column, 1);
        assert.equal(resolveGeneratedPosition(map, 99, 1), null); // line beyond mappings
        assert.equal(resolveGeneratedPosition(map, 1, 0), null); // columns are 1-based in reports
    });
});

// ---------------------------------------------------------------------------
// The Windows dual-set acceptance scenario against the local receiver double
// ---------------------------------------------------------------------------

describe('Windows x64/x86 source-map release', () => {
    it('produces clean package trees and complete diagnostic bundles for both sets', () => {
        const {x64, x86, bundles} = createBothSets('clean');

        for (const [fixture, bundle] of [[x64, bundles[X64]], [x86, bundles[X86]]]) {
            const inspection = inspectFrontend(fixture.pkgDir);
            assert.equal(inspection.clean, true, JSON.stringify(inspection.violations));

            // Every required runtime asset survives in the package frontend.
            const files = readdirSync(fixture.pkgDir, {recursive: true});
            assert.ok(files.includes('index.html'));
            assert.ok(files.includes(fixture.mainJsName));
            assert.ok(files.includes('styles-USU3PKBP.css'));
            assert.ok(files.includes('polyfills-4RR43EQJ.js'));
            assert.ok(files.includes('chunk-lazy-B8GNHgl-.js'));
            assert.ok(files.includes(join('assets', 'icons', 'favicon.ico')));

            // No standalone maps and no mapping addresses anywhere.
            assert.equal(files.some((f) => f.endsWith('.map')), false);
            for (const file of ['index.html', fixture.mainJsName, 'styles-USU3PKBP.css', 'polyfills-4RR43EQJ.js', 'chunk-lazy-B8GNHgl-.js']) {
                assert.doesNotMatch(readFileSync(join(fixture.pkgDir, file), 'utf8'), /sourceMappingURL/i, `${file} must not reference a map`);
            }
            // The functional code and HTML references are intact after stripping.
            assert.match(readFileSync(join(fixture.pkgDir, fixture.mainJsName), 'utf8'), /homeHotspot/);
            const html = readFileSync(join(fixture.pkgDir, 'index.html'), 'utf8');
            assert.match(html, /src="main-5ATIYEW4\.js"/);
            assert.match(html, /href="styles-USU3PKBP\.css"/);

            // The diagnostic bundle keeps the as-built mapped assets and maps.
            assert.ok(readdirSync(bundle.bundleDir).includes('bundle.json'));
            assert.ok(readdirSync(bundle.bundleDir).includes(`${fixture.mainJsName}.map`));
            assert.ok(readdirSync(bundle.bundleDir).includes('home.component-GX2TTNLO.css.map'));
            assert.match(readFileSync(join(bundle.bundleDir, fixture.mainJsName), 'utf8'), /sourceMappingURL=main-5ATIYEW4\.js\.map/);
            assert.equal(bundle.manifest.release, RELEASE);
            assert.equal(bundle.manifest.variant, fixture.variantId);
        }
    });

    for (const uploadOrder of [[X64, X86], [X86, X64]]) {
        it(`resolves each set to its own repo location regardless of upload order ${uploadOrder.join(' -> ')}`, () => {
            const {root, x64, x86, bundles} = createBothSets(`order-${uploadOrder[0]}-${uploadOrder[1]}`);
            const storeDir = join(root, 'receiver');
            const receiver = new DiagnosticReceiver(storeDir);

            const snapshotX64Before = snapshotTree(x64.pkgDir);
            const snapshotX86Before = snapshotTree(x86.pkgDir);

            // First upload: only one set of diagnostic materials exists.
            const firstVariant = uploadOrder[0];
            const firstFixture = firstVariant === X64 ? x64 : x86;
            const secondVariant = uploadOrder[1];
            const secondFixture = secondVariant === X64 ? x64 : x86;
            receiver.ingestBundle({release: RELEASE, variant: firstVariant, bundleDir: bundles[firstVariant].bundleDir});

            const firstResult = receiver.resolveReport(reportFor(firstFixture, firstVariant))[0];
            assert.equal(firstResult.status, 'resolved');
            assert.equal(firstResult.source, 'src/app/home/home.component.ts');
            assert.equal(firstResult.line, firstFixture.expectedLine);
            assert.equal(firstResult.column, firstFixture.expectedColumn);

            // The missing set keeps only the generated position.
            const missingResult = receiver.resolveReport(reportFor(secondFixture, secondVariant))[0];
            assert.equal(missingResult.status, 'generated-only');
            assert.equal(missingResult.reason, 'missing-diagnostic-materials');
            assert.deepEqual(missingResult.frame, secondFixture.frame);

            // The uploaded set stays accurate while the other is absent.
            const firstAgain = receiver.resolveFrame({
                release: RELEASE, variant: firstVariant, ...firstFixture.frame,
            });
            assert.equal(firstAgain.line, firstFixture.expectedLine);

            // Supplement the missing set later — via a fresh receiver instance
            // reading the same persisted store (no rebuild of installer input).
            const receiverAfterSupplement = new DiagnosticReceiver(storeDir);
            assert.equal(receiverAfterSupplement.hasMaterials(RELEASE, firstVariant), true);
            receiverAfterSupplement.ingestBundle({
                release: RELEASE, variant: secondVariant, bundleDir: bundles[secondVariant].bundleDir,
            });

            const resolvedX64 = receiverAfterSupplement.resolveReport(reportFor(x64, X64))[0];
            const resolvedX86 = receiverAfterSupplement.resolveReport(reportFor(x86, X86))[0];
            assert.equal(resolvedX64.status, 'resolved');
            assert.equal(resolvedX86.status, 'resolved');
            assert.equal(resolvedX64.source, x64.expectedSource);
            assert.equal(resolvedX64.line, 42);
            assert.equal(resolvedX64.column, 7);
            assert.equal(resolvedX86.source, x86.expectedSource);
            assert.equal(resolvedX86.line, 45); // three leading blank lines
            assert.equal(resolvedX86.column, 7);

            // Same generated (line, column) but the two sets must NOT share a
            // source location — the later upload never cross-resolves the first.
            assert.notEqual(resolvedX64.line, resolvedX86.line);

            // Re-upload / 补传 the first set; both resolutions remain stable.
            receiverAfterSupplement.ingestBundle({
                release: RELEASE, variant: firstVariant, bundleDir: bundles[firstVariant].bundleDir,
            });
            const afterReuploadX64 = receiverAfterSupplement.resolveReport(reportFor(x64, X64))[0];
            const afterReuploadX86 = receiverAfterSupplement.resolveReport(reportFor(x86, X86))[0];
            assert.equal(afterReuploadX64.line, 42);
            assert.equal(afterReuploadX86.line, 45);

            // Uploads and re-uploads never alter the package-ready trees:
            // same relative paths, sizes and SHA-256 bytes.
            assert.ok(sameSnapshot(snapshotTree(x64.pkgDir), snapshotX64Before));
            assert.ok(sameSnapshot(snapshotTree(x86.pkgDir), snapshotX86Before));
        });
    }

    it('with only x86 materials, x86 resolves and x64 stays generated-only', () => {
        const {root, x64, x86, bundles} = createBothSets('only-x86');
        const receiver = new DiagnosticReceiver(join(root, 'receiver'));
        receiver.ingestBundle({release: RELEASE, variant: X86, bundleDir: bundles[X86].bundleDir});

        const x86Result = receiver.resolveReport(reportFor(x86, X86))[0];
        assert.equal(x86Result.status, 'resolved');
        assert.equal(x86Result.line, 45);

        const x64Result = receiver.resolveReport(reportFor(x64, X64))[0];
        assert.equal(x64Result.status, 'generated-only');
        assert.deepEqual(x64Result.frame, x64.frame);
    });
});

// ---------------------------------------------------------------------------
// Optional real-build integration: SOURCE_MAP_E2E=1 node --test ...
// Runs the actual repository entry points and checks the real `dist` output.
// ---------------------------------------------------------------------------

const runRealBuild = process.env.SOURCE_MAP_E2E === '1';
(runRealBuild ? describe : describe.skip)('real ng build integration', () => {
    it('production build leaves dist clean and stages a default bundle', () => {
        const repoRoot = new URL('../', import.meta.url).pathname;
        const productionEnv = {...process.env};
        delete productionEnv.TAURI_DEBUG;
        const production = spawnSync(process.execPath, [join(repoRoot, 'scripts', 'ng-wrapper.js'), 'build'], {
            cwd: repoRoot,
            env: productionEnv,
            encoding: 'utf8',
            timeout: 200_000,
        });
        assert.equal(production.status, 0, production.stderr || production.stdout);
        const inspection = inspectFrontend(join(repoRoot, 'dist'));
        assert.equal(inspection.clean, true, JSON.stringify(inspection.violations));
        assert.ok(readdirSync(join(repoRoot, 'release', 'sourcemaps', 'default')).includes('bundle.json'));
    });

    it('TAURI_DEBUG build keeps script and style maps in dist', () => {
        const repoRoot = new URL('../', import.meta.url).pathname;
        const debug = spawnSync(process.execPath, [join(repoRoot, 'scripts', 'ng-wrapper.js'), 'build'], {
            cwd: repoRoot,
            env: {...process.env, TAURI_DEBUG: 'true'},
            encoding: 'utf8',
            timeout: 200_000,
        });
        assert.equal(debug.status, 0, debug.stderr || debug.stdout);
        const maps = readdirSync(join(repoRoot, 'dist'), {recursive: true}).filter((f) => f.endsWith('.map'));
        assert.ok(maps.length > 0, 'debug build must emit maps');
        const jsFiles = readdirSync(join(repoRoot, 'dist')).filter((f) => f.endsWith('.js'));
        assert.ok(jsFiles.some((f) => /sourceMappingURL/.test(readFileSync(join(repoRoot, 'dist', f), 'utf8'))),
            'debug scripts must retain mapping URLs');
    });
});
