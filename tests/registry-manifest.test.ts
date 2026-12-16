import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));
const pkg = read('package.json');
const manifest = read('server.json');

// The MCP Registry refuses a server whose name is not the published package's
// mcpName, and lists whatever version server.json states.
describe('MCP Registry manifest', () => {
  it('names the server as package.json does', () => {
    expect(manifest.name).toBe(pkg.mcpName);
  });

  it('lists this package at this version', () => {
    expect(manifest.version).toBe(pkg.version);
    expect(manifest.packages).toHaveLength(1);
    expect(manifest.packages[0]).toMatchObject({ registryType: 'npm', identifier: pkg.name, version: pkg.version });
  });

  it('keeps the description within the 100 characters the registry allows', () => {
    expect(manifest.description.length).toBeLessThanOrEqual(100);
  });

  it('names only environment variables the server reads', () => {
    const source = ['src/index.ts', 'src/credentials.ts'].map((f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')).join('\n');
    for (const { name } of manifest.packages[0].environmentVariables) expect(source).toContain(name);
  });
});
