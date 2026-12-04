import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { inject } from '../index.js';
import { resolveEndpoint } from '../src/endpoint.js';
import { findPackageRoot } from './root.js';

const root = findPackageRoot();
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
assert.equal(pkg.type, 'module');
assert.equal(pkg.exports['.'].types, './lib/index.d.ts');
assert.equal(pkg.exports['.'].default, './lib/index.js');
assert.equal(pkg.exports['./icon'], './icon.svg');
assert.equal(pkg.exports['./locale/*.json'], './locale/*.json');
assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
assert.deepEqual(inject, ['workspaceRegistry']);
assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0);
// The published package ships compiled JavaScript plus declarations only; the
// TypeScript sources stay in the repository.
for (const entry of pkg.files) {
  assert.doesNotMatch(entry, /\.mjs$/, entry);
  assert.doesNotMatch(entry, /(?<!\.d)\.ts$/, entry);
}
assert.ok(pkg.files.includes('lib/index.js') && pkg.files.includes('lib/src/*.js'));
// The compatibility floor is stated twice on purpose: engines.dsh gates the host
// profile, and the optional peer names the package that provides workspaceRegistry.
// Both must agree, and the peer must stay optional so installing the plugin never
// pulls a private harness package.
assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-workspace'], pkg.engines.dsh);
assert.equal(pkg.peerDependenciesMeta['@deepseek-ai/dsh-workspace'].optional, true);
assert.deepEqual(Object.keys(pkg.peerDependencies), ['@deepseek-ai/dsh-workspace']);
assert.deepEqual(Object.keys(pkg.peerDependenciesMeta), ['@deepseek-ai/dsh-workspace']);
assert.ok(!pkg.scripts?.preinstall && !pkg.scripts?.install && !pkg.scripts?.postinstall);
for (const path of [
  'lib/index.js', 'lib/index.d.ts', 'lib/src/endpoint.js', 'lib/src/paths.js',
  'lib/src/rpc.js', 'lib/src/server.js', 'cordis.patch.yml', 'icon.svg', 'README.md',
  'docs/protocol.md', 'LICENSE',
]) {
  assert.ok((await stat(join(root, path))).isFile(), `${path} is missing`);
}
for (const language of ['en', 'zh']) {
  const locale = JSON.parse(await readFile(join(root, 'locale', `${language}.json`), 'utf8'));
  assert.ok(locale.meta.title.length > 0);
  assert.ok(locale.meta.description.length > 0);
  assert.ok(!locale.meta.title.includes('My Decoration'));
}
const icon = await readFile(join(root, 'icon.svg'), 'utf8');
assert.ok(Buffer.byteLength(icon) < 256 * 1024);
assert.match(icon, /^<svg\s/);
assert.match(icon, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
assert.match(icon, /viewBox="0 0 64 64"/);
assert.match(icon, /<\/svg>\s*$/);
// Compiled output must be loadable as-is; there is no TypeScript runtime.
for (const path of [
  'lib/index.js', 'lib/src/endpoint.js', 'lib/src/paths.js', 'lib/src/rpc.js', 'lib/src/server.js',
  'lib/scripts/build-cli.js', 'lib/scripts/check-package.js', 'lib/scripts/verify-live.js',
  'lib/scripts/check-dsh-host.js',
]) {
  const result = spawnSync(process.execPath, ['--check', join(root, path)], { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `Syntax error in ${path}`);
}
console.log(`Package ${pkg.name}@${pkg.version}: manifest, runtime exports, localized resources and syntax OK.`);
console.log(`Current transport endpoint: ${resolveEndpoint()}`);
