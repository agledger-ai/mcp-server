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
    // Unpinned: the key statements this host could not check were assumed,
    // so the summary claims nothing about what was found and names both ways out.
    expect(content.uncomputable).toMatchObject({ assumed: 'data-and-key-statements', anchorAlgorithms: [] });
    expect(content.summary).toContain('No trust anchor this host can use was given');
    expect(content.summary).toContain("Next: pin the Server's current key of an algorithm this host computes (confirm it with the Server's operator)");
    expect(content.summary).toContain('or verify the same export where Ed25519 can be computed');
    expect(content.summary).not.toMatch(/Nothing was found wrong|with them verified, nothing fails|Do not report this as tampering/);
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

  it('reads COULD NOT VERIFY under each pin, with only data signatures assumed under the ES384 pin', async () => {
    const both = (await callPinned(history(), [pins.ed25519, pins.es384])).structuredContent as { verdict: string; summary: string; uncomputable: { assumed: string } };
    expect(both.verdict).toBe('unverifiable');
    expect(both.uncomputable.assumed).toBe('data');
    expect(both.summary).toContain('Next: verify the same export where Ed25519 can be computed');
    // Under the ES384 pin a key is trusted only through signatures this host
    // computed: the ES384 key's own half of the succession reaches the
    // Ed25519 key.
    const es384 = (await callPinned(history(), [pins.es384])).structuredContent as { verdict: string; summary: string; uncomputable: { assumed: string } };
    expect(es384.verdict).toBe('unverifiable');
    expect(es384.uncomputable.assumed).toBe('data');
    expect(es384.summary).toContain('only signatures over data were left unchecked');
    expect(es384.summary).toContain('Next: verify the same export where Ed25519 can be computed');
    const result = await callPinned(history(), [pins.ed25519]);
    expect(result.isError).toBeFalsy();
    const content = result.structuredContent as { verdict: string; summary: string; uncomputable: unknown };
    expect(content.verdict).toBe('unverifiable');
    expect(content.uncomputable).toMatchObject({ assumed: 'data-and-key-statements', anchorAlgorithms: ['Ed25519'] });
    expect(content.summary).toMatch(/^Verdict: COULD NOT VERIFY\. /);
    expect(content.summary).toContain('The trust anchor given is an Ed25519 key, which this host cannot use');
    expect(content.summary).toContain('The other findings listed (KEY_CLOSURE_INVALID) rest on key statements this host could not check');
    expect(content.summary).toContain('Rests on key statements this host could not check: KEY_CLOSURE_INVALID');
    expect(content.summary).toContain("Next: pin the Server's current key of an algorithm this host computes");
    expect(content.summary).not.toMatch(/Nothing was found wrong|with them verified, nothing fails|Do not report this as tampering/);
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

describe('agledger_verify on a host that refuses Ed25519: two Ed25519 keys before ES384', () => {
  it('reads FAIL with isError under the ES384 pin, naming the first key', async () => {
    const dir = join(import.meta.dirname, 'fixtures', 'es384-two-ed25519-keys');
    const two = JSON.parse(readFileSync(join(dir, 'pins.json'), 'utf8')) as { es384: string; ed1: string };
    const exp: unknown = JSON.parse(readFileSync(join(dir, 'export.json'), 'utf8'));
    const result = (await harness.client.callTool({ name: 'agledger_verify', arguments: { export: exp, trustAnchors: [two.es384] } })) as CallToolResult;
    expect(result.isError).toBe(true);
    const content = result.structuredContent as { verdict: string; summary: string };
    expect(content.verdict).toBe('failed');
    expect(content.summary).toContain(`its admission is a succession signed by ${two.ed1}`);
  });
});

describe('agledger_verify on a host that refuses Ed25519: forgeries of a record a Server signed under ES384', () => {
  const DIR = join(import.meta.dirname, 'fixtures', 'es384-forgeries');
  const pins = JSON.parse(readFileSync(join(DIR, 'pins.json'), 'utf8')) as { es384: string; ed25519: string; rows: Record<string, string> };
  const read = (file: string): unknown => JSON.parse(readFileSync(join(DIR, file), 'utf8'));
  const callPinned = async (exportData: unknown, trustAnchors: string[]) =>
    (await harness.client.callTool({ name: 'agledger_verify', arguments: { export: exportData, trustAnchors } })) as CallToolResult;

  it('the genuine record reads PASS under the ES384 pin', async () => {
    expect(((await callPinned(read('genuine.json'), [pins.es384])).structuredContent as { verdict: string }).verdict).toBe('trusted');
  });

  for (const [file, label] of Object.entries(pins.rows)) {
    it(`${label}: FAIL with isError under the ES384 pin and both pins`, async () => {
      for (const anchors of [[pins.es384], [pins.ed25519, pins.es384]]) {
        const result = await callPinned(read(file), anchors);
        expect(result.isError).toBe(true);
        const content = result.structuredContent as { verdict: string; brokenAt: { code: string } };
        expect(content.verdict).toBe('failed');
        expect(content.brokenAt.code).not.toBe('CHAIN_UNSUPPORTED_ALGORITHM');
      }
    });
  }
});

describe('agledger_verify on a walk, on a host that refuses Ed25519', () => {
  // See fixtures/ed25519-bulk/README.md.
  const PAGE = join(import.meta.dirname, 'fixtures', 'ed25519-bulk', 'page-01.json');
  const ED_PIN = (JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'ed25519-bulk', 'pin.json'), 'utf8')) as { ed25519: string }).ed25519;
  const page = () => JSON.parse(readFileSync(PAGE, 'utf8')) as { data: Array<{ previousHash: string | null }> };

  it('reads COULD NOT VERIFY, not an error, under the pin and with none, and never FAIL', async () => {
    for (const trustAnchors of [[ED_PIN], undefined]) {
      const result = (await harness.client.callTool({ name: 'agledger_verify', arguments: { export: [page()], ...(trustAnchors ? { trustAnchors } : {}) } })) as CallToolResult;
      expect(result.isError).toBe(false);
      const content = result.structuredContent as { verdict: string; summary: string; uncomputable: { algorithms: unknown[] } };
      expect(content.verdict).toBe('unverifiable');
      expect(content.uncomputable.algorithms).toEqual([{ algorithm: 'Ed25519', cause: 'host' }]);
      expect(content.summary.startsWith('Verdict: COULD NOT VERIFY the walk of the bulk export')).toBe(true);
      expect(content.summary.split('\n').at(-1)).toMatch(/^Next: verify the same pages where the algorithm can be computed/);
      expect(content.summary).not.toContain('FAIL');
    }
  });

  it('still fails a broken link it can compute', async () => {
    const broken = page();
    broken.data[2]!.previousHash = '00'.repeat(32);
    const result = (await harness.client.callTool({ name: 'agledger_verify', arguments: { export: broken, trustAnchors: [ED_PIN] } })) as CallToolResult;
    expect(result.isError).toBe(true);
    expect((result.structuredContent as { verdict: string }).verdict).toBe('failed');
  });
});

describe('agledger_verify on an org-read tree head, on a host that refuses Ed25519', () => {
  const FIX = join(import.meta.dirname, 'fixtures', 'read-log');
  const doc = (name: string) => JSON.parse(readFileSync(join(FIX, name), 'utf8')) as Record<string, unknown>;
  const PIN = 'sha256:15d63684b387235c47fe3a81e3004b928f4ea535236a2c1b47465ce5fdd7ce0e';

  it('reads COULD NOT VERIFY, not an error, pinned or not, and names where to verify instead', async () => {
    for (const trustAnchors of [[PIN], undefined]) {
      const result = (await harness.client.callTool({
        name: 'agledger_verify',
        arguments: { export: doc('checkpoint.json'), publicKeys: doc('verification-keys.json'), ...(trustAnchors ? { trustAnchors } : {}) },
      })) as CallToolResult;
      expect(result.isError).toBeFalsy();
      const content = result.structuredContent as { verdict: string; kind: string; summary: string };
      expect(content).toMatchObject({ verdict: 'unverifiable', kind: 'org-read-checkpoint' });
      expect(content.summary.startsWith('Verdict: COULD NOT VERIFY.')).toBe(true);
      expect(content.summary.split('\n').at(-1)).toMatch(/^Next: .*where Ed25519 can be computed/);
    }
  });
});
