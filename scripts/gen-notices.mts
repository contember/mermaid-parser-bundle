// Generate dist/THIRD_PARTY_NOTICES.txt for the published bundle.
//
// dist/index.mjs inlines code from mermaid's workspace packages and their npm
// dependencies (langium, chevrotain, lodash-es, …). Their licenses require the
// copyright and license notices to travel with redistributed copies, so we
// collect them from the packages that actually ended up in the bundle, as
// recorded in the esbuild metafile build-b.ts writes.
//
// For every bundled package: name, version, declared license, a link to its
// source, and the full text of its LICENSE / NOTICE / COPYING files.
// Identical texts are printed once, under the list of packages that use them.
//
// Fails if a bundled package has no license text, so new dependencies can't
// slip in unattributed.

import { readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, resolve, sep } from 'node:path';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MERMAID_ROOT = join(ROOT, 'mermaid-src');
const METAFILE = join(ROOT, 'dist/index.meta.json');
const OUTFILE = join(ROOT, 'dist/THIRD_PARTY_NOTICES.txt');

const LICENSE_FILE = /^(licen[cs]e|notice|copying)/i;

interface Pkg {
  name: string;
  version: string;
  license: string;
  source: string;
  texts: string[];
}

const mermaidRef = execFileSync('git', ['-C', MERMAID_ROOT, 'rev-parse', 'HEAD'], {
  encoding: 'utf8',
}).trim();

// Innermost directory above `file` with a package.json that has both a name
// and a version (nested package.jsons like `{"type":"module"}` don't count).
async function packageDir(file: string): Promise<string> {
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    const manifest = join(dir, 'package.json');
    if (!existsSync(manifest)) continue;
    const { name, version } = JSON.parse(await readFile(manifest, 'utf8'));
    if (name && version) return dir;
  }
  throw new Error(`no package.json found for ${file}`);
}

async function licenseTexts(dir: string): Promise<string[]> {
  const files = (await readdir(dir, { withFileTypes: true }))
    .filter((e) => e.isFile() && LICENSE_FILE.test(e.name))
    .map((e) => e.name)
    .sort();
  return Promise.all(files.map((f) => readFile(join(dir, f), 'utf8')));
}

function declaredLicense(manifest: { license?: unknown; licenses?: unknown }): string {
  const l = manifest.license ?? manifest.licenses;
  if (typeof l === 'string') return l;
  if (Array.isArray(l)) return l.map((x) => (typeof x === 'string' ? x : x.type)).join(' OR ');
  if (l && typeof l === 'object' && 'type' in l) return String(l.type);
  return 'UNKNOWN';
}

async function describe(dir: string): Promise<Pkg> {
  const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
  const { name, version } = manifest;
  const workspace = relative(join(MERMAID_ROOT, 'packages'), dir);
  const inMermaidRepo = !workspace.startsWith('..') && !workspace.includes(`node_modules`);
  let texts = await licenseTexts(dir);
  // Mermaid's own workspace packages are covered by the repository's LICENSE.
  if (inMermaidRepo && !texts.length) texts = await licenseTexts(MERMAID_ROOT);
  const source = inMermaidRepo
    ? `https://github.com/mermaid-js/mermaid/tree/${mermaidRef}/packages/${workspace.split(sep).join('/')}`
    : `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${version}.tgz`;
  return { name, version, license: declaredLicense(manifest), source, texts };
}

async function main() {
  const { inputs } = JSON.parse(await readFile(METAFILE, 'utf8'));
  const dirs = new Set<string>();
  for (const input of Object.keys(inputs)) {
    // Inputs in a plugin namespace (`autostub:…`) are generated stand-ins that
    // contain none of the original module's code.
    if (/^[a-z-]+:/.test(input)) continue;
    const path = resolve(ROOT, input.split('?')[0]);
    if (!path.startsWith(MERMAID_ROOT + sep)) continue; // our own src/ and stubs
    dirs.add(await packageDir(path));
  }

  const pkgs = (await Promise.all([...dirs].map(describe))).sort(
    (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version)
  );

  const missing = pkgs.filter((p) => !p.texts.length);
  if (missing.length) {
    throw new Error(
      `no license text found for: ${missing.map((p) => `${p.name}@${p.version}`).join(', ')}`
    );
  }

  // Group packages by identical (whitespace-normalised) license text.
  const groups = new Map<string, { text: string; pkgs: Pkg[] }>();
  for (const pkg of pkgs) {
    for (const text of pkg.texts) {
      const key = text.replace(/\s+/g, ' ').trim();
      const group = groups.get(key) ?? { text: text.trim(), pkgs: [] };
      group.pkgs.push(pkg);
      groups.set(key, group);
    }
  }

  const id = (p: Pkg) => `${p.name}@${p.version}`;
  const rule = '='.repeat(78);
  const out = [
    'THIRD-PARTY SOFTWARE NOTICES',
    '',
    'dist/index.mjs bundles code from the packages listed below, built from',
    `mermaid-js/mermaid at commit ${mermaidRef}.`,
    'Each package is listed with its license and a link to its source,',
    'followed by the full license and notice texts.',
    '',
    ...pkgs.map((p) => `${id(p)} (${p.license})\n  ${p.source}`),
    '',
    ...[...groups.values()].flatMap(({ text, pkgs }) => [
      rule,
      'The following packages include this text:',
      ...pkgs.map((p) => `  ${id(p)}`),
      '',
      text,
      '',
    ]),
  ];
  await writeFile(OUTFILE, out.join('\n'));
  console.log(
    `dist/THIRD_PARTY_NOTICES.txt ${pkgs.length} packages, ${groups.size} distinct license texts`
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
