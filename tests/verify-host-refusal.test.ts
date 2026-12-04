import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/server';

/**
 * A host whose OpenSSL FIPS provider is active: getFips() reports 1 and an
 * EdDSA verify() throws, everything else is real.
 */
vi.mock('node:crypto', async () => {
  const actual = await vi.importActual<typeof import('node:crypto')>('node:crypto');
  const isEd25519 = (key: unknown): boolean => {
    const candidate = key !== null && typeof key === 'object' && 'key' in key ? (key as { key: unknown }).key : key;
    return candidate !== null && typeof candidate === 'object'
      && (candidate as { asymmetricKeyType?: string }).asymmetricKeyType === 'ed25519';
  };
  return {
    ...actual,
    default: actual,
    getFips: () => 1,
    verify: (algorithm: unknown, data: unknown, key: unknown, signature: unknown) => {
      if (isEd25519(key)) {
        const err: Error & { code?: string } = new Error('error:03000096:digital envelope routines::operation not supported for this keytype');
        err.code = 'ERR_OSSL_EVP_OPERATION_NOT_SUPPORTED_FOR_THIS_KEYTYPE';
        throw err;
      }
      return (actual.verify as (...a: unknown[]) => boolean)(algorithm, data, key, signature);
    },
  };
});

const { generateKeyPairSync } = await import('node:crypto');
const { unverifiableDetail } = await import('@agledger/verify-core');
const { createTestHarness } = await import('./harness.js');
type TestHarness = Awaited<ReturnType<typeof createTestHarness>>;

const EXPORT = join(import.meta.dirname, 'fixtures', 'engine-export-valid.json');
const load = () => JSON.parse(readFileSync(EXPORT, 'utf8')) as { exportMetadata: { signingPublicKeys: Record<string, string> } };

let harness: TestHarness;
beforeAll(async () => {
  harness = await createTestHarness();
});
afterAll(async () => {
  await harness.cleanup();
});

const call = async (exportData: unknown) =>
  (await harness.client.callTool({ name: 'agledger_verify', arguments: { export: exportData } })) as CallToolResult;

describe('agledger_verify on a host that refuses Ed25519', () => {
  it('reads COULD NOT VERIFY, not an error, with the sentence and where to verify instead', async () => {
    const result = await call(load());
    expect(result.isError).toBeFalsy();
    const content = result.structuredContent as { verdict: string; valid: boolean; summary: string; uncomputable: { count: number; algorithms: unknown[] } };
    expect(content.verdict).toBe('unverifiable');
    expect(content.valid).toBe(false);
    expect(content.uncomputable.algorithms).toEqual([{ algorithm: 'Ed25519', cause: 'host' }]);
    expect(content.summary.startsWith(`Verdict: COULD NOT VERIFY. ${unverifiableDetail(content.uncomputable as never)}`)).toBe(true);
    expect(content.summary).toContain('Next: verify the same export where Ed25519 can be computed');
    expect(content.summary).not.toContain('FAIL');
  });

  it('with a key of a type the verifier cannot compute among its keys, reads FAIL with isError', async () => {
    const exp = load();
    exp.exportMetadata.signingPublicKeys['ab'.repeat(8)] = generateKeyPairSync('x25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const result = await call(exp);
    expect(result.isError).toBe(true);
    const content = result.structuredContent as { verdict: string; summary: string; uncomputable: { algorithms: unknown[] } };
    expect(content.uncomputable.algorithms).toEqual([{ algorithm: 'Ed25519', cause: 'host' }, { algorithm: null, cause: 'build' }]);
    expect(content.verdict).toBe('failed');
    expect(content.summary).not.toContain('Nothing was found wrong');
  });
});
