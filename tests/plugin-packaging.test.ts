// Packaging checks for the Cursor / Agent Plugins bundle. These do not
// launch Cursor; they catch broken manifests and npm/MCP name drift.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const readJson = async (rel: string) => JSON.parse(await readFile(join(root, rel), 'utf8'));

const PLUGIN_NAME = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const NAME_MAX = 64;

test('root plugin.json is a closed Agent Plugins 1.0 manifest', async () => {
  const manifest = await readJson('plugin.json');
  assert.equal(manifest.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
  assert.equal(manifest.name, 'hello-aigent');
  assert.equal(manifest.version, (await readJson('package.json')).version);
  assert.match(manifest.name, PLUGIN_NAME);
  assert.ok(manifest.name.length <= NAME_MAX);
  assert.equal(manifest.name, manifest.name.toLowerCase());
  assert.ok(typeof manifest.description === 'string' && manifest.description.length > 0);
  assert.equal(manifest.author.name, 'Hello Aigent / Adam Killam');
  assert.equal(manifest.author.email, 'hello@aifriendly.app');
  assert.equal(manifest.license, 'MIT');
  const allowed = new Set([
    '$schema',
    'name',
    'version',
    'description',
    'author',
    'homepage',
    'repository',
    'license',
    'keywords',
    'extensions',
  ]);
  for (const key of Object.keys(manifest)) {
    assert.ok(allowed.has(key), `unexpected plugin.json field: ${key}`);
  }
});

test('.cursor-plugin/plugin.json matches the portable name and relative logo', async () => {
  const cursor = await readJson('.cursor-plugin/plugin.json');
  const portable = await readJson('plugin.json');
  assert.equal(cursor.name, portable.name);
  assert.equal(cursor.version, portable.version);
  assert.ok(typeof cursor.description === 'string' && cursor.description.length > 0);
  assert.equal(cursor.author.name, portable.author.name);
  assert.equal(cursor.author.email, portable.author.email);
  assert.equal(cursor.logo, 'assets/logo.svg');
  assert.ok(!cursor.logo.startsWith('/') && !cursor.logo.includes('..'));
  assert.ok(existsSync(join(root, cursor.logo)), 'logo file missing');
  const logo = await readFile(join(root, cursor.logo), 'utf8');
  assert.match(logo, /viewBox="0 0 120 120"/);
  assert.match(logo, /fill="#E0531C"/);
  assert.match(logo, /stroke="#fff"/);
  assert.match(logo, /M16 43V77 M16 60H48 M48 30V90/);
  assert.match(logo, /M60 30 L100 60 L60 90 M77\.6 43\.2V76\.8/);
  assert.match(logo, /stroke="rgba\(10,10,10,0\.35\)"/);
  assert.doesNotMatch(logo, />HA</);
});

test('mcp.json is Agent Plugins stdio config for the published npm package', async () => {
  const mcp = await readJson('mcp.json');
  const pkg = await readJson('package.json');
  assert.equal(mcp.$schema, 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json');
  assert.deepEqual(Object.keys(mcp).sort(), ['$schema', 'mcpServers']);
  const server = mcp.mcpServers['hello-aigent'];
  assert.ok(server, 'expected mcpServers.hello-aigent');
  assert.equal(server.type, 'stdio');
  assert.equal(server.command, 'npx');
  assert.ok(Array.isArray(server.args));
  assert.ok(server.args.includes(pkg.name), `mcp.json must launch ${pkg.name}`);
  assert.equal(pkg.name, '@helloaigent-dev/subscriber');
  for (const key of Object.keys(server)) {
    assert.ok(
      ['type', 'command', 'args', 'env', 'cwd'].includes(key),
      `unexpected mcp server field: ${key}`,
    );
  }
});

test('skill frontmatter has name and a when-to-use description', async () => {
  const skill = await readFile(join(root, 'skills/hello-aigent/SKILL.md'), 'utf8');
  assert.ok(skill.startsWith('---\n'), 'SKILL.md must start with YAML frontmatter');
  const end = skill.indexOf('\n---', 4);
  assert.ok(end > 0, 'SKILL.md frontmatter is not closed');
  const fm = skill.slice(4, end);
  assert.match(fm, /^name:\s*hello-aigent\s*$/m);
  assert.match(fm, /^description:\s*[>|]?\s*$/m);
  assert.match(fm, /Use when/i);
  assert.match(fm, /https:\/\/example\.com\/\.well-known\/hello-aigent\.json/);
  assert.doesNotMatch(fm, /https:\/\/\s*\/\.well-known/);
  assert.doesNotMatch(fm, /<site>/);
  assert.match(skill, /\.well-known\/hello-aigent\.json/);
  assert.match(skill, /helloaigent\.dev/);
  assert.match(skill, /consent/i);
  assert.match(skill, /unverified/i);
});
