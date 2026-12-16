import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { verifyBulkExport, type VerifyBulkExportResult } from '@agledger/verify-core';
import { createTestHarness, type TestHarness } from './harness.js';
import { RESULT_LIST_LIMIT, boundedWalkResult, walkVerdictText } from '../src/verify-walk.js';

/**
 * `agledger_verify` on a walk of the bulk or schema-chain export, with
 * checkpoints and anchorDocuments, and on a record's audit export with
 * anchorDocuments and complianceRecords.
 * `fixtures/live-4.0.0/` and `fixtures/anchors-4.0.0/` say what each file is;
 * tests edit parsed copies, never the files.
 */
const LIVE = join(import.meta.dirname, 'fixtures', 'live-4.0.0');
const FX = join(import.meta.dirname, 'fixtures', 'anchors-4.0.0');
const text = (path: string): string => readFileSync(path, 'utf8');
const json = <T = Record<string, unknown>>(path: string): T => JSON.parse(text(path)) as T;
const files = (walk: string): string[] => readdirSync(join(LIVE, walk)).sort().map((f) => join(LIVE, walk, f));
const ndjsonPages = (): string[] => files('bulk-ndjson').map(text);
const schemaPages = (): Array<Record<string, unknown>> => files('schema-json').map((f) => json(f));
const PIN = (() => {
  const key = json<{ data: Array<{ publicKey: string }> }>(join(LIVE, 'verification-keys.json')).data[0]!;
  return `sha256:${createHash('sha256').update(Buffer.from(key.publicKey, 'base64')).digest('hex')}`;
})();
const MLDSA_PIN = json<{ mlDsa87: string }>(join(FX, 'pins.json')).mlDsa87;
const NEWEST = new Set(['01a24216-dc97-7147-8303-787463806990', '01a24216-dd6d-7b6d-92ab-f8407afe2e86', '01a24216-ddd1-761a-91c4-af9cd2723bde']);

/** Edit each line of an NDJSON page. */
const editLines = (page: string, edit: (line: Record<string, unknown>) => void): string =>
  page.split('\n').filter((l) => l.trim() !== '').map((l) => {
    const v = JSON.parse(l) as Record<string, unknown>;
    edit(v);
    return JSON.stringify(v);
  }).join('\n');

let harness: TestHarness;
beforeAll(async () => {
  harness = await createTestHarness();
});
afterAll(async () => {
  await harness.cleanup();
});

async function verify(args: Record<string, unknown>): Promise<{ result: CallToolResult; sc: Record<string, unknown>; summary: string }> {
  const result = (await harness.client.callTool({ name: 'agledger_verify', arguments: args })) as CallToolResult;
  const sc = result.structuredContent as Record<string, unknown>;
  return { result, sc, summary: typeof sc.summary === 'string' ? sc.summary : '' };
}

describe('agledger_verify on a walk of the bulk export', () => {
  it('verifies every chain of a whole walk under the pin, its pages in any order, as a JSON string or native array', async () => {
    for (const exported of [JSON.stringify(ndjsonPages()), ndjsonPages().reverse()]) {
      const { result, sc, summary } = await verify({ export: exported, trustAnchors: [PIN] });
      expect(result.isError).toBe(false);
      expect(Object.keys(sc)[0]).toBe('verdict');
      expect(sc).toMatchObject({ verdict: 'trusted', kind: 'bulk', valid: true, totalEntries: 69, verifiedEntries: 69, walk: { endsAtNullCursor: true, pages: 2 } });
      expect(sc.chains).toHaveLength(26);
      expect(summary.split('\n')[0]).toMatch(/^Verdict: PASS on the walk of the bulk export \(GET \/v1\/audit-vault\/export\)\. Nothing failed, the walk is complete/);
      expect(summary).toContain('Chains: 26 (26 whole, 0 held in part): 26 trusted.');
      expect(summary.split('\n').at(-1)).toMatch(/^Next: /);
    }
  });

  it('reads one NDJSON page, a walk that stops early, as VERIFIED, NOT ANCHORED, naming the incomplete walk and each chain held in part', async () => {
    const [first] = ndjsonPages();
    const { result, sc, summary } = await verify({ export: first, trustAnchors: [PIN] });
    expect(result.isError).toBe(false);
    expect(sc).toMatchObject({ verdict: 'unanchored', valid: true, walk: { endsAtNullCursor: false } });
    const lines = summary.split('\n');
    expect(lines[0]).toMatch(/^Verdict: VERIFIED, NOT ANCHORED on the walk of the bulk export .* NOT a trusted verdict: the walk does not end at a null nextCursor, or shows a page missing\./);
    expect(summary).toContain("The walk does NOT end at a null nextCursor, or shows a page missing, so no chain's tip is established");
    expect(summary).toContain('  - The last page has a nextCursor: more entries follow it.');
    expect(summary).toContain('12 of 12 chains are held only in part');
    expect(summary).toMatch(/\n {2}01a23f96-8044-7374-9ac5-7fa03a4ba4f1 positions 1-7, held in part, NOT ANCHORED: /);
    expect(lines.at(-1)).toMatch(/^Next: to hold every chain whole, fetch every page of the walk with agledger_api/);
  });

  it('fails an edited entry, naming its chain and position, with isError and the next step', async () => {
    const pages = ndjsonPages();
    pages[0] = editLines(pages[0]!, (l) => {
      if (l['recordId'] === '01a23f96-8044-7374-9ac5-7fa03a4ba4f1' && l['chainPosition'] === 3) l['payloadHash'] = '00'.repeat(32);
    });
    const { result, sc, summary } = await verify({ export: pages, trustAnchors: [PIN] });
    expect(result.isError).toBe(true);
    expect(sc).toMatchObject({ verdict: 'failed', brokenAt: { chainKey: '01a23f96-8044-7374-9ac5-7fa03a4ba4f1', position: 3, code: 'CHAIN_HASH_MISMATCH' } });
    expect(summary.split('\n')[0]).toMatch(/^Verdict: FAIL on the walk of the bulk export .*: CHAIN_HASH_MISMATCH in chain 01a23f96-8044-7374-9ac5-7fa03a4ba4f1 at position 3\./);
    expect(summary.split('\n').at(-1)).toMatch(/^Next: .*Report the walk as FAILED until then\.$/);
  });

  it('fails a key that differs between pages: EXPORT_PAGE_CONFLICT', async () => {
    const pages = ndjsonPages();
    pages[1] = editLines(pages[1]!, (l) => {
      if (l['kind'] === 'metadata') {
        const keys = l['signingPublicKeys'] as Record<string, string>;
        const kid = Object.keys(keys)[0]!;
        keys[kid] = keys[kid]!.replace(/.{8}$/, 'AAAAAAAA');
      }
    });
    const { sc, summary } = await verify({ export: pages, trustAnchors: [PIN] });
    expect(sc).toMatchObject({ verdict: 'failed', brokenAt: { chainKey: null, code: 'EXPORT_PAGE_CONFLICT' } });
    expect(summary).toMatch(/EXPORT_PAGE_CONFLICT on the pages/);
  });

  it('dates batched entries that carry no proof with exportDate, and names the chains that wait for their batch head', async () => {
    const pages = ndjsonPages().map((p) => editLines(p, (l) => {
      if (NEWEST.has(l['recordId'] as string)) delete l['batch'];
    }));
    expect((await verify({ export: pages, trustAnchors: [PIN] })).sc).toMatchObject({ verdict: 'failed', brokenAt: { code: 'BATCH_UNATTESTED' } });
    const { sc, summary } = await verify({ export: pages, trustAnchors: [PIN], exportDate: '2026-12-04T17:26:00Z' });
    expect(sc).toMatchObject({ verdict: 'unanchored', valid: true, readTime: { exportDate: '2026-12-04T17:26:00Z', source: 'option' } });
    expect(summary).toContain('Read time: 2026-12-04T17:26:00Z (latest), given as exportDate, for pages that state no read time.');
    expect(summary).toMatch(/held whole, NOT ANCHORED: no signature of its own verified/);
    expect(summary.split('\n').at(-1)).toMatch(/^Next: wait for the batch heads/);
  });

  it('judges batched entries against each page\'s own read time when the pages state one, with no exportDate', async () => {
    // The live pages predate exportMetadata.exportDate; these copies state it on the NDJSON metadata line, as a Server from 4.0.0 does.
    const pages = ndjsonPages().map((p) => editLines(p, (l) => {
      if (l['kind'] === 'metadata') l['exportDate'] = '2026-12-04T17:26:00Z';
      if (NEWEST.has(l['recordId'] as string)) delete l['batch'];
    }));
    const { sc, summary } = await verify({ export: pages, trustAnchors: [PIN] });
    expect(sc).toMatchObject({ verdict: 'unanchored', valid: true, readTime: { exportDate: '2026-12-04T17:26:00Z', source: 'pages', undated: [] } });
    expect(summary).toContain('Read time: 2026-12-04T17:26:00Z (latest), each page read at its own exportMetadata.exportDate.');
    // An exportDate given beside pages that state their own changes nothing, and a note says so.
    const given = await verify({ export: pages, trustAnchors: [PIN], exportDate: '2026-12-05T00:00:00Z' });
    expect(given.sc).toMatchObject({ verdict: 'unanchored', readTime: { source: 'pages' } });
    expect((given.sc['walk'] as { notes: string[] }).notes).toContain('exportDate 2026-12-05T00:00:00Z was given, and every page states its own read time (exportMetadata.exportDate): each page was read at its own.');
  });

  it('puts an empty held-back retry page after the page whose cursor it hands back, wherever it sits in the array', async () => {
    const [first, last] = ndjsonPages() as [string, string];
    // The retry a held-back walk can serve: no entries, and the cursor it was sent handed back.
    const meta = JSON.parse(first.split('\n')[0]!) as Record<string, unknown>;
    const retry = JSON.stringify({ ...meta, heldBack: true, retryAfterSeconds: 1 });
    for (const order of [[last, retry, first], [retry, first, last], [first, last, retry]]) {
      const { sc } = await verify({ export: order, trustAnchors: [PIN] });
      expect(sc).toMatchObject({ verdict: 'trusted', totalEntries: 69, walk: { endsAtNullCursor: true, pages: 3, incomplete: [] } });
    }
  });

  it('asks for trustAnchors when none were given', async () => {
    const { sc, summary } = await verify({ export: ndjsonPages() });
    expect(sc.verdict).toBe('unanchored');
    expect(summary.split('\n').at(-1)).toMatch(/^Next: call agledger_verify again with trustAnchors/);
  });
});

describe('agledger_verify on a walk of the schema-chain export', () => {
  it('verifies the walk under the pin, held to the org its entries sign and to expectedEntryCount', async () => {
    const { sc, summary } = await verify({ export: schemaPages(), trustAnchors: [PIN] });
    expect(sc).toMatchObject({
      verdict: 'trusted',
      kind: 'schema-chain',
      orgId: '01a23f95-ffb9-7fd5-99db-01662f3642a7',
      orgIdSource: 'signed',
      checkpointKey: 'aae1d7f9-6a48-87e2-9ef7-2a245584c602',
      serverStatement: { chainIntegrity: true, total: 8 },
    });
    expect(summary).toContain('Schema chain: org 01a23f95-ffb9-7fd5-99db-01662f3642a7 (the org id the entries sign), checkpoint key aae1d7f9-6a48-87e2-9ef7-2a245584c602.');
    expect((await verify({ export: schemaPages(), trustAnchors: [PIN], expectedEntryCount: 8 })).sc.verdict).toBe('trusted');
    expect((await verify({ export: schemaPages(), trustAnchors: [PIN], expectedEntryCount: 9 })).sc.verdict).toBe('failed');
  });

  it('reaches no verdict on a walk with no entries: EMPTY_WALK', async () => {
    const { result, sc } = await verify({ export: [json(files('schema-serverwide')[0]!)], trustAnchors: [PIN] });
    expect(result.isError).toBe(true);
    expect(sc).toMatchObject({
      error: true,
      code: 'EMPTY_WALK',
      message: 'NO VERDICT: the walk of the schema-chain export (GET /v1/audit-vault/schema-chain/export) in 1 page holds no entries, so nothing was verified.',
    });
    expect(sc).not.toHaveProperty('verdict');
  });
});

describe('agledger_verify on a walk: checkpoints, anchorDocuments and the query', () => {
  const listed = (): Record<string, unknown> => json(join(LIVE, 'checkpoints.json'));

  it('holds 9 of 26 chain ends to a signed checkpoint, as a page or an array of pages, and says so in the summary', async () => {
    for (const checkpoints of [listed(), [listed()], JSON.stringify(listed())]) {
      const { result, sc, summary } = await verify({ export: ndjsonPages(), trustAnchors: [PIN], checkpoints });
      expect(result.isError).toBe(false);
      expect(sc.verdict).toBe('trusted');
      const chains = sc.chains as Array<{ heldTo: { by: string } }>;
      expect(chains.filter((c) => c.heldTo.by === 'signed_checkpoint')).toHaveLength(9);
      expect(summary).toContain('Chain ends: each verified through the last position the walk holds; 9 of 26 held there by a signed checkpoint, 17 by the page content (9 listed checkpoints compared; result.chains[].heldTo gives each).');
      expect(summary).toMatch(/\nQuery: no to bound, agentId [0-9a-f-]+, established by the pages' bulkExport\.queryHash\./);
    }
    const { summary } = await verify({ export: ndjsonPages(), trustAnchors: [PIN] });
    expect(summary).toContain('0 of 26 held there by a signed checkpoint, 26 by the page content (pass checkpoints');
  });

  it('fails a chain whose listed checkpoint signs another payloadHash', async () => {
    const page = listed() as { data: Array<Record<string, unknown>> };
    page.data.find((r) => r['chain'] === 'record')!['payloadHash'] = 'ab'.repeat(32);
    const { result, sc } = await verify({ export: ndjsonPages(), trustAnchors: [PIN], checkpoints: page });
    expect(result.isError).toBe(true);
    expect(sc.verdict).toBe('failed');
  });

  it('compares anchorDocuments with the chains the walk holds, judged through exportDate, naming each chain', async () => {
    const { result, sc, summary } = await verify({
      export: ndjsonPages(),
      trustAnchors: [PIN],
      exportDate: '2026-12-04T17:26:00Z',
      anchorDocuments: [json(join(FX, 'anchors', 'cut.json'))],
    });
    expect(result.isError).toBe(false);
    expect(sc.anchors).toMatchObject({ judgedThroughIat: 1796405159, judgedThroughSource: 'exportDate', counts: { notComparable: 1 } });
    expect(summary).toContain('Anchors: 1 document(s): agree 0, disagree 0, accounted 0, not comparable 1; none was compared with a chain, so this run holds nothing to the bucket.');
    expect(summary).toContain('  Judged through: iat 1796405159 (2026-12-04T17:25:59.000Z), from exportDate, less one second.');
    expect(summary).toContain('[not comparable, key_unknown] 611beb82-9c8f-4d75-9288-444f15ff73a3 position 5: anchorDocuments[0]:');
  });
});

describe('agledger_verify: what a walk refuses', () => {
  it('refuses the inputs a walk does not read, an exportDate that is no instant and checkpoints that are no page, before a verdict', async () => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ checkpoints: { checkpointing: {} } }, /^checkpoints is not a page of GET \/v1\/audit-vault\/checkpoints/],
      [{ checkpoints: [json(join(LIVE, 'checkpoints.json')), { data: 'x' }] }, /^checkpoints\[1\] is not a page of GET \/v1\/audit-vault\/checkpoints/],
      [{ checkpoints: [] }, /^checkpoints is an empty array/],
      [{ complianceRecords: json(join(FX, 'attestation', 'compliance-record.json')) }, /^complianceRecords applies to a record's audit export/],
      [{ expectedEntryCount: 69 }, /^expectedEntryCount holds one chain's length, and a walk of the bulk export/],
      [{ exportDate: 'yesterday' }, /^exportDate must be an RFC 3339 instant/],
    ];
    for (const [extra, message] of cases) {
      const { result, sc } = await verify({ export: ndjsonPages(), ...extra });
      expect(result.isError).toBe(true);
      expect(sc.code).toBe('INVALID_ARGUMENT');
      expect(sc.message).toMatch(message);
      expect(sc).not.toHaveProperty('verdict');
    }
  });

  it('refuses an array that is not one walk, naming why', async () => {
    const cases: Array<[unknown[], RegExp]> = [
      [[...ndjsonPages(), schemaPages()[0]], /^The array holds pages of both/],
      [[schemaPages()[0], { entries: [] }], /^export\[1\] is not a page of GET \/v1\/audit-vault\/export/],
      [[], /^`export` is an empty array/],
    ];
    for (const [exported, message] of cases) {
      const { sc } = await verify({ export: exported });
      expect(sc).toMatchObject({ error: true, code: 'INVALID_EXPORT' });
      expect(sc.message).toMatch(message);
      expect(sc.suggestion).toMatch(/^Fetch every page of the walk with agledger_api/);
    }
  });
});

describe('agledger_verify on an audit export: anchorDocuments and complianceRecords', () => {
  const BUCKET = 'anchors/bucket/vault-anchors/default/611beb82-9c8f-4d75-9288-444f15ff73a3/2.json';
  const EXPORT = (): Record<string, unknown> => json(join(FX, 'anchors', 'export.json'));

  it('agrees with an anchor from the bucket, its key read from its path, and says what it compared', async () => {
    const { result, sc, summary } = await verify({
      export: EXPORT(),
      trustAnchors: [MLDSA_PIN],
      anchorDocuments: [{ source: BUCKET, document: json(join(FX, BUCKET)) }],
    });
    expect(result.isError).toBe(false);
    expect(sc).toMatchObject({ verdict: 'trusted', optionalChecks: { anchors: 'applied' }, anchors: { counts: { agree: 1, disagree: 0, accounted: 0, notComparable: 0 } } });
    expect((sc.anchors as { verdicts: Array<{ objectKey: string }> }).verdicts[0]!.objectKey).toBe('vault-anchors/default/611beb82-9c8f-4d75-9288-444f15ff73a3/2.json');
    expect(summary).toMatch(/\nAnchors: 1 document\(s\): agree 1, disagree 0, accounted 0, not comparable 0; judged through iat /);
    expect(summary).toContain('Coverage: lastEntryPosition, coveredThroughPosition, coverage, uncoveredFromPosition, uncoveredEntries held to the entries and the checkpoint.');
  });

  it('fails ANCHOR_CHAIN_CUT on a bare anchor document above the last entry, unless a verified acknowledgement accounts for it', async () => {
    const cut = json(join(FX, 'anchors', 'cut.json'));
    const failed = await verify({ export: EXPORT(), trustAnchors: [MLDSA_PIN], anchorDocuments: JSON.stringify([cut]) });
    expect(failed.result.isError).toBe(true);
    expect(failed.sc).toMatchObject({ verdict: 'failed', brokenAt: { code: 'ANCHOR_CHAIN_CUT', position: 5 } });
    expect(failed.summary).toContain('[ANCHOR_CHAIN_CUT] position 5: anchorDocuments[0]:');
    const acked = await verify({
      export: json(join(FX, 'anchors', 'export-acknowledged.json')),
      trustAnchors: [MLDSA_PIN],
      anchorDocuments: [cut, json(join(FX, 'anchors', 'late.json'))],
      exportDate: '2026-12-03T08:11:44.366Z',
    });
    expect(acked.sc).toMatchObject({ verdict: 'trusted', acknowledgedRewinds: { present: 1, verified: 1 }, anchors: { counts: { accounted: 1, notComparable: 1 } } });
    expect(acked.summary).toContain('Lost history: 1/1 acknowledgement(s) verified from their own envelopes');
    expect(acked.summary).toContain('[not comparable, signed_after_read] position 9');
  });

  it("holds a compliance record's body to the contentHash its entry signs", async () => {
    const exp = json(join(FX, 'attestation', 'export.json'));
    const record = (name: string) => json(join(FX, 'attestation', name));
    const matched = await verify({ export: exp, trustAnchors: [MLDSA_PIN], complianceRecords: record('compliance-record.json') });
    expect(matched.sc).toMatchObject({ verdict: 'trusted', optionalChecks: { attestation_bodies: 'applied' } });
    expect(matched.summary).toContain('Attestations: 1 content-bound entry, 1 body held to its signed contentHash.');
    expect((await verify({ export: exp, trustAnchors: [MLDSA_PIN] })).summary).toContain('(pass complianceRecords to hold each body)');
    const edited = await verify({ export: exp, trustAnchors: [MLDSA_PIN], complianceRecords: [record('compliance-record-edited.json')] });
    expect(edited.sc).toMatchObject({ verdict: 'failed', brokenAt: { code: 'CONTENT_HASH_MISMATCH', position: 3 } });
    const list = { data: [record('compliance-record.json'), record('compliance-record-unsigned.json')] };
    expect((await verify({ export: exp, trustAnchors: [MLDSA_PIN], complianceRecords: JSON.stringify(list) })).sc).toMatchObject({ brokenAt: { code: 'CONTENT_ROW_UNSIGNED' } });
  });

  it('refuses exportDate, a malformed anchor list and a compliance record that is not one, before a verdict', async () => {
    const cases: Array<[Record<string, unknown>, string, RegExp]> = [
      [{ exportDate: 'yesterday' }, 'INVALID_ARGUMENT', /^exportDate must be an RFC 3339 instant/],
      [{ exportDate: '2020-01-01T00:00:00Z' }, 'INVALID_ARGUMENT', /exportDate 2020-01-01T00:00:00Z is earlier than the entry at position 1/],
      [{ checkpoints: json(join(LIVE, 'checkpoints.json')) }, 'INVALID_ARGUMENT', /^checkpoints applies to a walk of GET \/v1\/audit-vault\/export/],
      [{ anchorDocuments: ['x'] }, 'INVALID_ARGUMENT', /^anchorDocuments\[0\] is not an object/],
      [{ anchorDocuments: '{not json' }, 'INVALID_JSON', /^Argument `anchorDocuments` is not valid JSON/],
      [{ complianceRecords: { id: 'x' } }, 'INVALID_ARGUMENT', /is not a compliance record/],
    ];
    for (const [extra, code, message] of cases) {
      const { result, sc } = await verify({ export: EXPORT(), trustAnchors: [MLDSA_PIN], ...extra });
      expect(result.isError).toBe(true);
      expect(sc.code).toBe(code);
      expect(sc.message).toMatch(message);
      expect(sc).not.toHaveProperty('verdict');
    }
  });

  it('reads an acknowledgements argument as an array, and refuses one that is not JSON', async () => {
    const ok = await verify({ export: EXPORT(), trustAnchors: [MLDSA_PIN], acknowledgements: [json(join(FX, 'anchors', 'export-acknowledged.json'))] });
    expect(ok.sc).toHaveProperty('suppliedAcknowledgements');
    const bad = await verify({ export: EXPORT(), trustAnchors: [MLDSA_PIN], acknowledgements: '{not json' });
    expect(bad.result.isError).toBe(true);
    expect(bad.sc.code).toBe('INVALID_JSON');
  });

  it('holds an anchor above the last entry at not anchored until the caller gives the time it read the export', async () => {
    const late = json(join(FX, 'anchors', 'late.json'));
    const unstated = await verify({ export: EXPORT(), trustAnchors: [MLDSA_PIN], anchorDocuments: [late] });
    expect(unstated.sc.verdict).toBe('unanchored');
    expect((unstated.sc.capped as Array<{ reason: string }>).map((c) => c.reason)).toContain('read_time_not_given');
    expect(unstated.summary).toContain('Not anchored because');
    expect(unstated.summary.split('\n').at(-1)).toContain('exportDate');
  });
});

describe('a walk of more chains than a result lists', () => {
  const bulkResult = (): VerifyBulkExportResult => verifyBulkExport(ndjsonPages(), { trustAnchors: [PIN] });

  it('leaves a walk inside the limit as verify-core returned it', () => {
    const whole = bulkResult();
    const { result, shortened } = boundedWalkResult(whole);
    expect(shortened).toEqual({});
    expect(JSON.stringify(result)).toBe(JSON.stringify(whole));
  });

  it('lists the failed chain first, counts what it cut, and keeps the verdict and the totals', () => {
    const base = bulkResult();
    const failed = { ...base.chains[0]!, chainKey: 'the-failed-one', result: { ...base.chains[0]!.result, verdict: 'failed' as const } };
    const chains = [...Array.from({ length: RESULT_LIST_LIMIT + 50 }, (_, i) => ({ ...base.chains[1]!, chainKey: `c${i}` })), failed];
    const whole = { ...base, verdict: 'failed' as const, chains };
    const { result, shortened } = boundedWalkResult(whole);

    expect(result.chains).toHaveLength(RESULT_LIST_LIMIT);
    expect(result.chains.map((c) => c.chainKey).slice(0, 3)).toEqual(['the-failed-one', 'c0', 'c1']);
    expect(shortened).toEqual({ chains: { total: RESULT_LIST_LIMIT + 51, listed: RESULT_LIST_LIMIT } });
    expect(result).toMatchObject({ verdict: 'failed', totalEntries: 69 });
    expect(whole.chains).toHaveLength(RESULT_LIST_LIMIT + 51);

    const lines = walkVerdictText({ ...whole, keyTrust: whole.keyTrust! }, shortened).split('\n');
    expect(lines.at(-2)).toContain('result.chains lists 100 of 151');
    expect(lines.at(-1)).toMatch(/^Next: /);
  });
});
