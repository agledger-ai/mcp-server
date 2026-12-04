import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { generateKeyPairSync, sign } from 'node:crypto';
import { join } from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createTestHarness, type TestHarness } from './harness.js';

/**
 * `agledger_verify` on the org-read log. The documents in fixtures/read-log
 * are a Server 3.0.0 dump's read log (two leaves, one signed tree head) in
 * the shapes GET /v1/audit/org-reads, .../checkpoints and .../proof serve:
 * the envelopes and signatures are the Server's own, and the proof's path is
 * computed per RFC 9162.
 */
const FIX = join(import.meta.dirname, 'fixtures', 'read-log');
const doc = (name: string) => JSON.parse(readFileSync(join(FIX, name), 'utf8')) as Record<string, unknown>;
const PIN = 'sha256:15d63684b387235c47fe3a81e3004b928f4ea535236a2c1b47465ce5fdd7ce0e';
const keys = doc('verification-keys.json');
const head = doc('checkpoint.json');

let harness: TestHarness;
beforeAll(async () => {
  harness = await createTestHarness();
});
afterAll(async () => {
  await harness.cleanup();
});

async function verify(args: Record<string, unknown>): Promise<{ result: CallToolResult; sc: Record<string, unknown>; summary: string }> {
  const result = (await harness.client.callTool({ name: 'agledger_verify', arguments: args })) as CallToolResult;
  const sc = (result.structuredContent ?? {}) as Record<string, unknown>;
  return { result, sc, summary: typeof sc.summary === 'string' ? sc.summary : '' };
}
const lines = (summary: string): string[] => summary.split('\n');

describe('agledger_verify on an org-read tree head', () => {
  it('is trusted under the pin: the summary leads with the verdict and ends with the next step', async () => {
    for (const exported of [JSON.stringify(head), head]) {
      const { result, sc, summary } = await verify({ export: exported, publicKeys: JSON.stringify(keys), trustAnchors: [PIN] });
      expect(result.isError).toBe(false);
      expect(Object.keys(sc)[0]).toBe('verdict');
      expect(sc).toMatchObject({ verdict: 'trusted', kind: 'org-read-checkpoint', checkpoint: { state: 'verified', treeSize: 2 } });
      expect(lines(summary)[0]).toMatch(/^Verdict: PASS\./);
      expect(lines(summary).at(-1)).toMatch(/^Next: to check that a read is in this tree head, fetch its proof/);
    }
  });

  it('is VERIFIED, NOT ANCHORED without trustAnchors, with the next step naming them', async () => {
    const { result, sc, summary } = await verify({ export: head, publicKeys: keys });
    expect(result.isError).toBe(false);
    expect(sc.verdict).toBe('unanchored');
    expect(lines(summary)[0]).toMatch(/^Verdict: VERIFIED, NOT ANCHORED\./);
    expect(lines(summary).at(-1)).toMatch(/^Next: call agledger_verify again with trustAnchors/);
  });

  it('fails an altered root or signature, isError set, with the code and its next step', async () => {
    const altered = await verify({ export: { ...head, rootHash: '00'.repeat(32) }, publicKeys: keys, trustAnchors: [PIN] });
    expect(altered.result.isError).toBe(true);
    expect(altered.sc).toMatchObject({ verdict: 'failed', brokenAt: { code: 'TENANT_CHECKPOINT_CLAIM_MISMATCH' } });
    expect(lines(altered.summary)[0]).toMatch(/^Verdict: FAIL: TENANT_CHECKPOINT_CLAIM_MISMATCH\./);
    expect(lines(altered.summary).at(-1)).toMatch(/^Next: /);
    const bytes = Buffer.from(head['coseSign1Base64'] as string, 'base64');
    bytes[bytes.length - 1] = bytes.at(-1)! ^ 0x01;
    const sig = await verify({ export: { ...head, coseSign1Base64: bytes.toString('base64') }, publicKeys: keys, trustAnchors: [PIN] });
    expect(sig.sc).toMatchObject({ verdict: 'failed', brokenAt: { code: 'TENANT_CHECKPOINT_SIGNATURE_INVALID' } });
  });

  it('verifies a witness co-signature under cosignerKeys, and fails an altered one', async () => {
    const witness = generateKeyPairSync('ed25519');
    const spki = witness.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const good = sign(null, Buffer.from(head['coseSign1Base64'] as string, 'base64'), witness.privateKey);
    const cosigned = (s: Buffer) => ({ ...head, witnessKeyId: 'auditor', witnessSignature: s.toString('base64'), witnessCosignedAt: '2026-12-03T09:00:00.000Z' });
    const ok = await verify({ export: cosigned(good), publicKeys: keys, trustAnchors: [PIN], cosignerKeys: { auditor: spki } });
    expect(ok.sc).toMatchObject({ verdict: 'trusted', checkpoint: { cosignature: { state: 'verified' } } });
    expect(ok.summary).toContain('witness co-signature verified (auditor)');
    const altered = Buffer.from(good);
    altered[1] = altered[1]! ^ 0x01;
    const bad = await verify({ export: cosigned(altered), publicKeys: keys, trustAnchors: [PIN], cosignerKeys: JSON.stringify({ auditor: spki }) });
    expect(bad.sc).toMatchObject({ verdict: 'failed', brokenAt: { code: 'TENANT_CHECKPOINT_COSIGNATURE_INVALID' } });
    const required = await verify({ export: head, publicKeys: keys, trustAnchors: [PIN], requireCosignature: true });
    expect(required.sc).toMatchObject({ verdict: 'failed', brokenAt: { code: 'TENANT_CHECKPOINT_COSIGNATURE_INVALID' } });
  });
});

describe('agledger_verify on an org-read inclusion proof', () => {
  it('holds from the listing row, saying its columns are bound to nothing signed, and from the dump row', async () => {
    const fromEntry = await verify({ export: head, proof: doc('proof.json'), leaf: doc('entry.json'), publicKeys: keys, trustAnchors: [PIN] });
    expect(fromEntry.sc).toMatchObject({ verdict: 'trusted', kind: 'org-read-proof', inclusion: 'included', leaf: { source: 'entry', fieldsBound: false } });
    expect(fromEntry.summary).toContain('bound to nothing signed');
    const fromPage = await verify({ export: head, proof: doc('proof.json'), leaf: doc('org-reads.json'), publicKeys: keys, trustAnchors: [PIN] });
    expect(fromPage.sc).toMatchObject({ verdict: 'trusted', inclusion: 'included' });
    const fromRow = await verify({ export: head, proof: doc('proof.json'), leaf: doc('dump-row.json'), publicKeys: keys, trustAnchors: [PIN] });
    expect(fromRow.sc).toMatchObject({ verdict: 'trusted', leaf: { source: 'envelope', fieldsBound: true } });
  });

  it('fails a wrong index and a leaf whose bytes moved under its served hash', async () => {
    const wrong = await verify({ export: head, proof: { ...doc('proof.json'), leafIndex: 0 }, publicKeys: keys });
    expect(wrong.sc).toMatchObject({ verdict: 'failed', brokenAt: { code: 'TENANT_READ_PROOF_INVALID' } });
    const row = doc('dump-row.json');
    const bytes = Buffer.from(row['cose_sign1'] as string, 'base64');
    bytes[bytes.length - 2] = bytes.at(-2)! ^ 0x01;
    const moved = await verify({ export: head, proof: doc('proof.json'), leaf: { ...row, cose_sign1: bytes.toString('base64') }, publicKeys: keys });
    expect(moved.sc).toMatchObject({ verdict: 'failed', brokenAt: { code: 'TENANT_READ_LEAF_HASH_MISMATCH' } });
  });
});

describe('agledger_verify on the org-read listings', () => {
  it('walks pages of both listings in any order and recomputes the signed root', async () => {
    const { result, sc, summary } = await verify({ export: [doc('checkpoints.json'), doc('org-reads.json')], publicKeys: keys, trustAnchors: [PIN] });
    expect(result.isError).toBe(false);
    expect(sc).toMatchObject({ verdict: 'trusted', kind: 'org-read-log', heldTo: { by: 'signed_checkpoint', treeSize: 2 } });
    expect(summary).toContain('Held to: signed tree head');
  });
});

describe('agledger_verify: org-read argument errors', () => {
  it('requires publicKeys, refuses a proof as export, and refuses arguments that do not apply', async () => {
    const noKeys = await verify({ export: head });
    expect(noKeys.result.isError).toBe(true);
    expect(JSON.stringify(noKeys.result.content)).toContain('publicKeys is required');
    const proofAsExport = await verify({ export: doc('proof.json'), publicKeys: keys });
    expect(JSON.stringify(proofAsExport.result.content)).toContain('Pass the tree head it is for as export');
    const stray = await verify({ export: head, publicKeys: keys, expectedEntryCount: 2 });
    expect(JSON.stringify(stray.result.content)).toContain('expectedEntryCount does not apply to the org-read log');
    const elsewhere = await verify({ export: { exportMetadata: {}, entries: [] }, proof: doc('proof.json') });
    expect(JSON.stringify(elsewhere.result.content)).toContain('proof applies to the org-read log');
  });
});
