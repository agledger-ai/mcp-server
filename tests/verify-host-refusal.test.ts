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

  it('with its entries checked under a key of a type the verifier cannot compute, reads FAIL with isError', async () => {
    const exp = load() as { exportMetadata: { signingPublicKeys: Record<string, string> }; entries: Array<{ integrity: { signingKeyId: string } }> };
    exp.exportMetadata.signingPublicKeys[exp.entries[0]!.integrity.signingKeyId] = generateKeyPairSync('x25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const result = await call(exp);
    expect(result.isError).toBe(true);
    const content = result.structuredContent as { verdict: string; summary: string };
    expect(content.verdict).toBe('failed');
    expect(content.summary).not.toContain('Nothing was found wrong');
  });
});

describe('agledger_verify on a host that refuses Ed25519, a Server that moved to ES384', () => {
  // Its Ed25519 history, with the closure the ES384 key signed for the
  // Ed25519 key. pins.json names its keys.
  const DIR = join(import.meta.dirname, 'fixtures', 'es384-successor');
  const pins = (JSON.parse(readFileSync(join(DIR, 'pins.json'), 'utf8')) as Record<string, { ed25519: string; es384: string }>)['ed25519-history.json']!;
  const history = () => JSON.parse(readFileSync(join(DIR, 'ed25519-history.json'), 'utf8')) as { entries: Array<{ chainPosition: number; integrity: { payloadHash: string } }> };
  const callPinned = async (exportData: unknown, trustAnchors: string[]) =>
    (await harness.client.callTool({ name: 'agledger_verify', arguments: { export: exportData, trustAnchors } })) as CallToolResult;

  it('reads COULD NOT VERIFY under each pin, and lists the findings that follow from the refused checks under the Ed25519 pin', async () => {
    for (const anchors of [[pins.es384], [pins.ed25519, pins.es384]]) {
      expect(((await callPinned(history(), anchors)).structuredContent as { verdict: string }).verdict).toBe('unverifiable');
    }
    const result = await callPinned(history(), [pins.ed25519]);
    expect(result.isError).toBeFalsy();
    const content = result.structuredContent as { verdict: string; summary: string };
    expect(content.verdict).toBe('unverifiable');
    expect(content.summary).toMatch(/^Verdict: COULD NOT VERIFY\. /);
    expect(content.summary).toContain('The other findings listed (KEY_CLOSURE_INVALID) follow from those checks');
    expect(content.summary).toContain('Follows from the checks this host could not compute: KEY_CLOSURE_INVALID');
    expect(content.summary).not.toContain('FAIL');
  });

  it('with an entry hash altered, under the ES384 pin, names that entry and sums up the uncomputed checks', async () => {
    const exp = history();
    exp.entries[2]!.integrity.payloadHash = 'cc'.repeat(32);
    const result = await callPinned(exp, [pins.es384]);
    expect(result.isError).toBe(true);
    const content = result.structuredContent as { verdict: string; summary: string };
    expect(content.verdict).toBe('failed');
    expect(content.summary).toMatch(new RegExp(`^Verdict: FAIL at position ${exp.entries[2]!.chainPosition}: CHAIN_HASH_MISMATCH`));
    expect(content.summary).toMatch(/Beside that, \d+ signature checks under Ed25519 could not be computed on this host/);
  });
});
