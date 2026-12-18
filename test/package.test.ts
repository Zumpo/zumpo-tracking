import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const pkgRoot = fileURLToPath(new URL('..', import.meta.url));

let workDir: string;
let packageDir: string;
let packedFiles: string[];
let packedManifest: {
  name: string;
  version: string;
  private?: boolean;
  license?: string;
  exports?: Record<string, unknown>;
  main?: string;
  types?: string;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
};

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [relative(packageDir, full)];
  });
}

function exportTargets(node: unknown): string[] {
  if (typeof node === 'string') return [node];
  if (node && typeof node === 'object') return Object.values(node).flatMap(exportTargets);
  return [];
}

beforeAll(() => {
  workDir = mkdtempSync(join(tmpdir(), 'zumpo-tracking-dual-pack-'));
  execFileSync('pnpm', ['pack', '--pack-destination', workDir], {
    cwd: pkgRoot,
    stdio: 'pipe',
  });
  const tarball = readdirSync(workDir).find((name) => name.endsWith('.tgz'));
  if (!tarball) throw new Error(`pnpm pack did not produce a tarball in ${workDir}`);
  execFileSync('tar', ['-xzf', join(workDir, tarball), '-C', workDir]);
  packageDir = join(workDir, 'package');

  // Link @zumpo/tracking, a minimal dual-module @zumpo/sdk stub, and optional
  // react peer dep inside the isolated temp consumer dir so Node resolves real
  // published subpath exports without touching any file outside the package.
  mkdirSync(join(workDir, 'node_modules', '@zumpo'), { recursive: true });
  symlinkSync(packageDir, join(workDir, 'node_modules', '@zumpo', 'tracking'), 'dir');

  const sdkStubDir = join(workDir, 'node_modules', '@zumpo', 'sdk');
  mkdirSync(sdkStubDir, { recursive: true });
  writeFileSync(
    join(sdkStubDir, 'package.json'),
    JSON.stringify({
      name: '@zumpo/sdk',
      version: '0.4.0',
      exports: {
        '.': {
          import: './index.mjs',
          require: './index.cjs',
        },
      },
    }),
  );
  writeFileSync(join(sdkStubDir, 'index.mjs'), 'export class ZumpoClient {}\n');
  writeFileSync(join(sdkStubDir, 'index.cjs'), 'exports.ZumpoClient = class ZumpoClient {};\n');

  const reactDir = join(pkgRoot, 'node_modules', 'react');
  if (existsSync(reactDir)) {
    symlinkSync(reactDir, join(workDir, 'node_modules', 'react'), 'dir');
  }

  packedFiles = walk(packageDir).sort();
  packedManifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
}, 120_000);

afterAll(() => {
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

describe('@zumpo/tracking dual ESM + CJS packaging', () => {
  it('publishes with MIT license, optional peer deps, and no leaked src/test files', () => {
    expect(packedManifest.name).toBe('@zumpo/tracking');
    expect(packedManifest.version).toBe('0.2.0');
    expect(packedManifest.private).toBeUndefined();
    expect(packedManifest.license).toBe('MIT');
    expect(packedManifest.peerDependencies).toEqual({
      next: '>=13',
      react: '>=18',
    });
    expect(packedManifest.peerDependenciesMeta).toEqual({
      next: { optional: true },
      react: { optional: true },
    });
    expect(packedFiles).toContain('LICENSE');
    expect(packedFiles).toContain('README.md');

    const leaked = packedFiles.filter(
      (p) =>
        p.startsWith('src/') ||
        p.startsWith('test/') ||
        p.endsWith('.map') ||
        p.endsWith('tsconfig.json') ||
        p.endsWith('tsconfig.build.json') ||
        p.endsWith('tsconfig.cjs.json'),
    );
    expect(leaked).toEqual([]);
  });

  it('resolves every exports/main/types target inside the tarball', () => {
    const targets = [
      ...exportTargets(packedManifest.exports),
      packedManifest.main,
      packedManifest.types,
    ].filter((t): t is string => typeof t === 'string');

    expect(targets).toContain('./dist/index.js');
    expect(targets).toContain('./dist/cjs/index.js');
    expect(targets).toContain('./dist/index.d.ts');
    expect(targets).toContain('./dist/next.js');
    expect(targets).toContain('./dist/cjs/next.js');
    expect(targets).toContain('./dist/next.d.ts');
    expect(targets).toContain('./dist/proxy.js');
    expect(targets).toContain('./dist/cjs/proxy.js');
    expect(targets).toContain('./dist/server.js');
    expect(targets).toContain('./dist/cjs/server.js');

    for (const target of targets) {
      expect(existsSync(join(packageDir, target)), `${target} missing from tarball`).toBe(true);
    }
  });

  it('loads both . and ./next subpaths via Node ESM import and CJS require', () => {
    const esmOut = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        [
          "import * as root from '@zumpo/tracking';",
          "import * as next from '@zumpo/tracking/next';",
          'console.log(JSON.stringify({',
          '  track: typeof root.track,',
          '  handler: typeof root.createZumpoTrackingHandler,',
          '  client: typeof root.createTrackingClient,',
          '  eventId: typeof root.generateEventId,',
          '  ctx: typeof root.extractTrackingContext,',
          '  script: typeof root.renderZumpoTrackingScript,',
          '  nextHandler: typeof next.createZumpoTrackingHandler,',
          '  nextTrack: typeof next.trackFromNextRequest,',
          '  nextProps: typeof next.getZumpoTrackingScriptProps,',
          '  nextComponent: typeof next.ZumpoTracking,',
          '}));',
        ].join(' '),
      ],
      { cwd: workDir, encoding: 'utf8' },
    );

    expect(JSON.parse(esmOut)).toEqual({
      track: 'function',
      handler: 'function',
      client: 'function',
      eventId: 'function',
      ctx: 'function',
      script: 'function',
      nextHandler: 'function',
      nextTrack: 'function',
      nextProps: 'function',
      nextComponent: 'function',
    });

    const req = createRequire(join(workDir, 'consumer.cjs'));
    expect(req.resolve('@zumpo/tracking').replace(/\\/g, '/')).toMatch(/\/dist\/cjs\/index\.js$/);
    expect(req.resolve('@zumpo/tracking/next').replace(/\\/g, '/')).toMatch(/\/dist\/cjs\/next\.js$/);

    const cjsRoot = req('@zumpo/tracking') as Record<string, unknown>;
    const cjsNext = req('@zumpo/tracking/next') as Record<string, unknown>;
    expect(typeof cjsRoot.track).toBe('function');
    expect(typeof cjsRoot.createZumpoTrackingHandler).toBe('function');
    expect(typeof cjsNext.trackFromNextRequest).toBe('function');
    expect(typeof cjsNext.renderZumpoTrackingScript).toBe('function');
  });
});
