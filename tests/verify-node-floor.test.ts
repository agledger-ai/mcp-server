import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createTestHarness, type TestHarness } from './harness.js';

const EXPORT = join(import.meta.dirname, 'fixtures', 'engine-export-valid.json');

let harness: TestHarness;
beforeAll(async () => {
  harness = await createTestHarness();
});
afterAll(async () => {
  await harness.cleanup();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const call = async () =>
  (await harness.client.callTool({ name: 'agledger_verify', arguments: { export: JSON.parse(readFileSync(EXPORT, 'utf8')) } })) as CallToolResult;

describe('agledger_verify on a Node.js older than the floor', () => {
  it('declares the floor in package.json', () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { engines: { node: string } };
    expect(pkg.engines.node).toBe('>=24.6.0');
  });

  it('leads the summary with the runtime and marks the result', async () => {
    vi.spyOn(process, 'version', 'get').mockReturnValue('v24.5.0');
    const content = (await call()).structuredContent as { summary: string; runtime?: unknown };
    expect(content.runtime).toEqual({ belowFloor: true, nodeVersion: 'v24.5.0', floor: '24.6.0' });
    expect(content.summary).toMatch(/^RUNTIME BELOW THE NODE\.JS FLOOR\. This Node\.js runtime \(v24\.5\.0\) does not compute ML-DSA/);
    expect(content.summary).toContain('Do not report the result below as verified or as tampering.');
    expect(content.summary).toContain('Node.js 24.6.0 or later and call agledger_verify again');
  });

  it('leads the summary of a walk with the runtime too', async () => {
    vi.spyOn(process, 'version', 'get').mockReturnValue('v24.5.0');
    const dir = join(import.meta.dirname, 'fixtures', 'live-4.0.0', 'schema-json');
    const pages = ['page-01.json', 'page-02.json', 'page-03.json'].map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as unknown);
    const result = (await harness.client.callTool({ name: 'agledger_verify', arguments: { export: pages } })) as CallToolResult;
    const content = result.structuredContent as { summary: string; runtime?: unknown };
    expect(content.runtime).toEqual({ belowFloor: true, nodeVersion: 'v24.5.0', floor: '24.6.0' });
    expect(content.summary).toMatch(/^RUNTIME BELOW THE NODE\.JS FLOOR\. This Node\.js runtime \(v24\.5\.0\) does not compute ML-DSA/);
    expect(content.summary).toContain('call agledger_verify again with the same pages.');
  });

  it('says nothing of it at or above the floor', async () => {
    const content = (await call()).structuredContent as { summary: string; runtime?: unknown };
    expect(content.runtime).toBeUndefined();
    expect(content.summary).not.toContain('NODE.JS FLOOR');
  });
});
