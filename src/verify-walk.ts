/**
 * What `agledger_verify` reads beside a record's audit export: the pages of a
 * walk of `GET /v1/audit-vault/export` or `GET /v1/audit-vault/schema-chain/export`
 * (verified with verify-core's `verifyBulkExport` and `verifySchemaChainExport`,
 * which put the pages in walk order), the anchor documents and compliance records an audit export is held to, and
 * the summary lines for each. Read and worded as `agledger-verify` reads and
 * words them.
 */
import {
  anchorObjectKeyOfPath,
  auditVaultExportKind,
  belowFloorNotice,
  pinPredatesDetail,
  suggestion,
  unverifiableDetail,
  type AnchorDocumentInput,
  type AnchorVerdict,
  type ExportChainResult,
  type KeyTrustReport,
  type VerdictCap,
  type VerifyBulkExportResult,
  type VerifyExportResult,
  type VerifySchemaChainExportResult,
  type VaultCheckpointsPage,
  type WalkAnchorsReport,
} from '@agledger/verify-core';

export type WalkResult = VerifyBulkExportResult | VerifySchemaChainExportResult;
export type WalkKind = WalkResult['kind'];

/** One page of a walk as the caller gave it: the parsed JSON page, or a page's NDJSON text. */
export type WalkPage = Record<string, unknown> | string;

/** At most this many items of each list in a walk's result reach the MCP client. */
export const RESULT_LIST_LIMIT = 100;

/** How many items a shortened list holds in full, and how many are listed. */
export interface ShortenedList {
  total: number;
  listed: number;
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function parseLine(line: string | undefined): unknown {
  if (line === undefined) return undefined;
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/**
 * The kind of one page, or null when it is no page of either export. An NDJSON
 * page is a metadata line, then the entry lines.
 */
function pageKind(page: unknown): WalkKind | null {
  if (typeof page === 'string') {
    const meta = parseLine(page.split(/\r?\n/).find((l) => l.trim() !== ''));
    if (!isObject(meta) || meta['kind'] !== 'metadata' || !isObject(meta['chainMetadata'])) return null;
    return auditVaultExportKind({ data: [], chainMetadata: meta['chainMetadata'] });
  }
  return auditVaultExportKind(page);
}

/** True when the text is the NDJSON of one export page: its first line is a page's metadata line. */
export function isNdjsonPage(text: string): boolean {
  return pageKind(text) !== null;
}

/** Why the `export` argument cannot be read as one walk. */
export interface WalkRefusal {
  refused: string;
}

/**
 * The pages of the walk `value` holds, or null when it is not a walk (a
 * record's audit export, or anything else the record-export path reports on).
 * A walk is one page (parsed, or its NDJSON text) or an array of them, in any
 * order: verify-core puts them in walk order by what they hold (`walk.order`).
 */
export function exportWalk(value: unknown): { kind: WalkKind; pages: WalkPage[] } | WalkRefusal | null {
  if (!Array.isArray(value)) {
    const kind = pageKind(value);
    return kind === null ? null : { kind, pages: [value as WalkPage] };
  }
  if (value.length === 0) {
    return { refused: '`export` is an empty array. Pass a record\'s audit export, or the pages of one walk as an array.' };
  }
  const kinds = value.map((p) => pageKind(p));
  const notPage = kinds.indexOf(null);
  const first = kinds[0];
  if (notPage !== -1 || first === null || first === undefined) {
    return {
      refused:
        `export[${Math.max(notPage, 0)}] is not a page of GET /v1/audit-vault/export or GET /v1/audit-vault/schema-chain/export ` +
        '(a parsed JSON page, or a page\'s NDJSON text). An array is read as the pages of one walk.',
    };
  }
  if (new Set(kinds).size > 1) {
    return {
      refused: 'The array holds pages of both GET /v1/audit-vault/export and GET /v1/audit-vault/schema-chain/export. Verify each walk on its own.',
    };
  }
  return { kind: first, pages: value as WalkPage[] };
}

/** The export a walk is of, as the summary names it. */
export function walkWhat(kind: WalkKind): string {
  return kind === 'bulk' ? 'the bulk export (GET /v1/audit-vault/export)' : 'the schema-chain export (GET /v1/audit-vault/schema-chain/export)';
}

/**
 * The `anchorDocuments` argument: an array whose items are `{ source, document,
 * objectKey? }`, or bare anchor documents (the JSON the Server wrote to the
 * anchor bucket). A bare document's `source` is its place in the array. Where
 * no `objectKey` is given it is read from `source` when that is a bucket path
 * (`.../vault-anchors/<instanceId>/<chainKey>/<P>.json`).
 */
export function anchorDocumentList(value: unknown): AnchorDocumentInput[] | string {
  const items = Array.isArray(value) ? value : [value];
  const out: AnchorDocumentInput[] = [];
  for (const [i, item] of items.entries()) {
    if (!isObject(item)) return `anchorDocuments[${i}] is not an object: give each as an anchor document or { source, document, objectKey? }.`;
    if ('document' in item) {
      if (item['source'] !== undefined && typeof item['source'] !== 'string') return `anchorDocuments[${i}].source must be a string.`;
      if (item['objectKey'] !== undefined && typeof item['objectKey'] !== 'string') return `anchorDocuments[${i}].objectKey must be a string.`;
      const source = typeof item['source'] === 'string' ? item['source'] : `anchorDocuments[${i}]`;
      const objectKey = typeof item['objectKey'] === 'string' ? item['objectKey'] : anchorObjectKeyOfPath(source);
      out.push({ source, document: item['document'], ...(objectKey !== undefined ? { objectKey } : {}) });
    } else {
      out.push({ source: `anchorDocuments[${i}]`, document: item });
    }
  }
  return out;
}

/**
 * The `checkpoints` argument: one page of `GET /v1/audit-vault/checkpoints`
 * as the Server returned it, or an array of its pages. A page is an object
 * whose `data` is an array; its rows go to verify-core as sent.
 */
export function checkpointPageList(value: unknown): VaultCheckpointsPage[] | string {
  const pages = Array.isArray(value) ? value : [value];
  if (pages.length === 0) return 'checkpoints is an empty array: give a page of GET /v1/audit-vault/checkpoints ({ "data": [...] }) or an array of them.';
  for (const [i, page] of pages.entries()) {
    if (!isObject(page) || !Array.isArray(page['data'])) {
      return `checkpoints${Array.isArray(value) ? `[${i}]` : ''} is not a page of GET /v1/audit-vault/checkpoints ({ "data": [...] }): give the response body as sent, or an array of them.`;
    }
  }
  return pages as VaultCheckpointsPage[];
}

const iso = (iat: number | null): string => (iat === null ? 'unknown' : new Date(iat * 1000).toISOString());

/** A document of another chain, which `result.anchors.verdicts` lists one by one but the summary counts. */
const elsewhere = (v: AnchorVerdict): boolean => v.kind === 'not_comparable' && v.reason === 'other_chain';

/** Past the list limit, the documents that disagree come first, so none is what a cut leaves out; a shorter list keeps its order. */
function worstAnchorsFirst<V extends AnchorVerdict>(verdicts: readonly V[]): readonly V[] {
  if (verdicts.length <= RESULT_LIST_LIMIT) return verdicts;
  return verdicts.toSorted((a, b) => Number(b.kind === 'disagree') - Number(a.kind === 'disagree'));
}

/** The verdict lines of the summary, with the documents of other chains counted on one line. */
function anchorVerdictLines<V extends AnchorVerdict & { chainKey?: string | null }>(verdicts: readonly V[]): string[] {
  const other = verdicts.filter(elsewhere);
  const compared = worstAnchorsFirst(verdicts.filter((v) => !elsewhere(v)));
  const lines = compared.slice(0, RESULT_LIST_LIMIT).map((v) => anchorVerdictLine(v, v.chainKey));
  if (compared.length > RESULT_LIST_LIMIT) lines.push(`  ...and ${compared.length - RESULT_LIST_LIMIT} more; see result.anchors.verdicts.`);
  if (other.length > 0) {
    const chains = new Set(other.map((v) => v.detail.match(/a checkpoint of chain ([0-9a-f-]{36})/i)?.[1] ?? v.source)).size;
    lines.push(`  [not comparable, other_chain] ${other.length} document(s) are checkpoints of ${chains} other chain(s), not compared with this one (see result.anchors.verdicts)`);
  }
  return lines;
}

/** One sentence naming what holds a result at not anchored. */
export function capSummary(capped: readonly VerdictCap[]): string {
  const by = new Set(capped.map((c) => c.reason));
  const parts = [
    by.has('walk_not_read_to_end') ? 'the walk does not end at a null nextCursor, or shows a page missing' : null,
    by.has('chain_set_undecided') ? 'a checkpoint names a chain the walk holds no entry of, and the walk cannot place it inside or outside its query' : null,
    by.has('read_time_not_given') ? 'an anchor or listed checkpoint signs a position above the last entry held, and only the time you read the artifact (exportDate) tells entries written since from a cut' : null,
  ].filter((x) => x !== null);
  return `${parts.join('; and ')}.`;
}

/** The "not anchored because" lines: each cap's sentence. */
export function capLines(capped: readonly VerdictCap[]): string[] {
  if (capped.length === 0) return [];
  const shown = capped.slice(0, LISTED);
  return [
    `Not anchored because: ${capped.length} reason${capped.length === 1 ? '' : 's'} hold this result at VERIFIED, NOT ANCHORED:`,
    ...shown.map((c) => `  - [${c.reason}] ${c.detail}`),
    ...(capped.length > shown.length ? [`  ...and ${capped.length - shown.length} more; see result.capped.`] : []),
  ];
}

function anchorVerdictLine(v: AnchorVerdict, chainKey?: string | null): string {
  const at = [chainKey ?? null, v.position === null ? null : `position ${v.position}`].filter((x) => x !== null).join(' ');
  const where = at === '' ? '' : `${at}: `;
  const tag = v.kind === 'agree' ? `agree, ${v.how === 'same_bytes' ? 'same envelope' : 'same tip'}`
    : v.kind === 'disagree' ? v.code
      : v.kind === 'accounted' ? `accounted, ${v.code}`
        : `not comparable, ${v.reason}`;
  const unsigned = v.unsignedDisagreements.length > 0 ? ` Unsigned fields that differ from the signed checkpoint (listed, not judged): ${v.unsignedDisagreements.join('; ')}.` : '';
  return `  [${tag}] ${where}${v.detail}${unsigned}`;
}

/**
 * The summary lines on an audit export's checkpoint coverage, its
 * acknowledgements of lost history, the anchor documents given and its
 * content-bound entries. The same content as `agledger-verify`'s report.
 */
export function exportEvidenceLines(result: VerifyExportResult): string[] {
  const lines: string[] = [];
  const cov = result.checkpointCoverage;
  if (cov.applicability === 'applied') lines.push(`Coverage: ${cov.checked.join(', ')} held to the entries and the checkpoint.`);
  const acks = result.acknowledgedRewinds;
  if (acks.present > 0) {
    lines.push(`Lost history: ${acks.verified}/${acks.present} acknowledgement(s) verified from their own envelopes; an acknowledgement's link in the platform-ops chain is established only by a dump of that chain (agledger-verify).`);
    lines.push(...acks.items.map((a) => `  [${a.state}] ${a.detail}`));
  }
  const given = result.suppliedAcknowledgements;
  if (given.present > 0) {
    lines.push(`Acknowledgements: ${given.verified}/${given.present} given as acknowledgements verified from their own envelopes; an acknowledgement's link in the platform-ops chain is established only by a dump of that chain (agledger-verify).`);
    lines.push(...given.items.map((a) => `  [${a.state}] ${a.detail}`));
  }
  const anchors = result.anchors;
  if (anchors.applicability !== 'skipped_no_input') {
    const c = anchors.counts;
    const compared = c.agree + c.disagree + c.accounted;
    lines.push(
      `Anchors: ${anchors.verdicts.length} document(s): agree ${c.agree}, disagree ${c.disagree}, accounted ${c.accounted}, not comparable ${c.notComparable}` +
        `${compared === 0 ? '; none was compared with the chain, so this run holds nothing to the bucket' : ''}; judged through iat ${iso(anchors.judgedThroughIat)}.`,
    );
    const e = anchors.embeddedCheckpoint;
    if (e !== null) {
      lines.push(`  embedded checkpoint at position ${e.position}: ${e.found === 'absent' ? 'no document given holds it' : `held by ${e.source ?? 'a document'} (${e.found === 'same_bytes' ? 'same envelope' : 'same tip, re-signed'})`}${e.objectKey === null ? '' : `; the Server's unsigned hint names ${e.objectKey}`}`);
    }
    lines.push(...anchorVerdictLines(anchors.verdicts));
    if (c.disagree > 0 && acks.present === 0 && given.present === 0) {
      lines.push('Lost history: no acknowledgement is in reach. A rewind the operator acknowledged is a RESTORE_EPOCH entry on the platform-ops chain: pass acknowledgements, an /audit-export of a record the rewind covers (its checkpointEvidence lists it) or the pages of a bulk export walk under a platform key.');
    }
  }
  const att = result.attestations;
  if (att.entries.length > 0 || att.otherRecords.length > 0) {
    const held = att.entries.filter((e) => e.body === 'matched').length;
    lines.push(
      `Attestations: ${att.entries.length} content-bound entr${att.entries.length === 1 ? 'y' : 'ies'}, ${held} body held to its signed contentHash` +
        `${att.applicability === 'skipped_no_input' ? ' (pass complianceRecords to hold each body)' : ''}.`,
    );
    for (const e of att.entries) {
      lines.push(`  [${e.body}] ${e.detail}${e.serverContentBinding === null ? '' : ` The Server's own answer, unsigned and outside this verdict: contentBinding ${e.serverContentBinding}.`}`);
    }
    if (att.otherRecords.length > 0) {
      lines.push(`  ${att.otherRecords.length} compliance record(s) given as complianceRecords belong to another record, and were not held to this one:`);
    }
    for (const o of att.otherRecords) lines.push(`  [other record] compliance record ${o.id} belongs to record ${o.recordId}; not judged here`);
  }
  return lines;
}

/** At most this many chains are named in the summary; `chains` in the result lists more. */
const LISTED = 20;

function chainsSummary(chains: readonly ExportChainResult[]): string {
  const by = new Map<string, number>();
  for (const c of chains) by.set(c.result.verdict, (by.get(c.result.verdict) ?? 0) + 1);
  const slices = chains.filter((c) => c.extent === 'slice').length;
  const verdicts = ['trusted', 'unanchored', 'unverifiable', 'failed'].filter((v) => by.has(v)).map((v) => `${by.get(v)} ${v}`).join(', ');
  return `${chains.length} (${chains.length - slices} whole, ${slices} held in part): ${verdicts}`;
}

function verdictWord(v: string): string {
  return v === 'unanchored' ? 'NOT ANCHORED' : v === 'unverifiable' ? 'COULD NOT VERIFY' : v === 'failed' ? 'FAILED' : 'trusted';
}

/** Why one chain did not read trusted, in a few words. */
function chainWhy(c: ExportChainResult): string {
  const r = c.result;
  if (r.verdict === 'failed' || r.verdict === 'unverifiable') {
    return r.brokenAt !== undefined ? `${r.brokenAt.code} at position ${r.brokenAt.position}` : r.verdict;
  }
  if (c.extent === 'slice') return c.sliceReason ?? 'held in part';
  if (r.historySeal.unsealedKeys.length > 0) return 'signed by a classical key no history seal covers';
  if (r.keyTrust.status === 'no_anchored_signature') return 'no signature of its own verified (each entry waiting for its batch head, or written before the install began signing)';
  if (r.keyTrust.status === 'no_anchor') return 'no trustAnchors given';
  return r.keyTrust.detail;
}

/**
 * The verdict of a walk as text, ending with the next step, carried as the
 * result's `summary`. It leads with the verdict, says plainly when the walk
 * is not established as complete and which chains it holds only in part, and
 * names each chain that did not read trusted.
 */
export function walkVerdictText(result: WalkResult & { keyTrust: KeyTrustReport }, shortened: Record<string, ShortenedList> = {}): string {
  const keyTrust = result.keyTrust;
  const v = result.verdict;
  const what = walkWhat(result.kind);
  const lines: string[] = [];
  const below = result.chains.filter((c) => c.result.verdict !== 'trusted');
  const slices = result.chains.filter((c) => c.extent === 'slice');
  // A Node.js older than the floor does not compute ML-DSA: whatever follows
  // was reached on a runtime whose verdict nobody should act on.
  if (result.runtime !== undefined) {
    lines.push(
      `RUNTIME BELOW THE NODE.JS FLOOR. ${belowFloorNotice(result.runtime)} Do not report the result below as verified or as tampering. Next: run this MCP server on Node.js ${result.runtime.floor} or later and call agledger_verify again with the same pages.`,
    );
  }
  const counts = `${result.verifiedEntries}/${result.totalEntries} entries verified, in ${result.chains.length} chain${result.chains.length === 1 ? '' : 's'} over ${result.walk.pages} page${result.walk.pages === 1 ? '' : 's'}.`;
  if (v === 'failed') {
    const b = result.brokenAt;
    lines.push(
      b === undefined
        ? `Verdict: FAIL on the walk of ${what}.`
        : `Verdict: FAIL on the walk of ${what}: ${b.code} ${b.chainKey === null ? 'on the pages' : `in chain ${b.chainKey} at position ${b.position}`}.${b.detail ? ` ${b.detail}` : ''}`,
    );
    lines.push('Verification FAILED: a chain, or the pages themselves, do not hold up.');
  } else if (v === 'unverifiable') {
    lines.push(`Verdict: COULD NOT VERIFY the walk of ${what}. ${unverifiableDetail(result.uncomputable)}`);
  } else if (v === 'trusted') {
    lines.push(
      `Verdict: PASS on the walk of ${what}. Nothing failed, the walk is complete, and every chain was held whole and checked under a key the signed key statements link to a trust anchor you gave (${keyTrust.anchors.join(', ')}). ${counts}`,
    );
  } else if (!result.valid && keyTrust.successorPins.length > 0) {
    lines.push(`Verdict: NOT ANCHORED on the walk of ${what}. ${pinPredatesDetail(keyTrust.successorPins)}`);
  } else if (!result.valid) {
    lines.push(
      `Verdict: NOT ANCHORED on the walk of ${what}. The trustAnchors (${keyTrust.anchors.join(', ')}) reach none of the signing keys here, so every signed entry reads unanchored, ` +
        'but the walk verifies without them: this is the result for pages from another Server than the one pinned, and equally for pages re-signed wholesale under keys of their own. NOT a trusted verdict.',
    );
  } else {
    lines.push(
      result.capped.length > 0 && keyTrust.status === 'walked'
        ? `Verdict: VERIFIED, NOT ANCHORED on the walk of ${what}. Nothing failed, but this is NOT a trusted verdict: ${capSummary(result.capped)}`
        : `Verdict: VERIFIED, NOT ANCHORED on the walk of ${what}. Nothing failed, but this is NOT a trusted verdict: ${below.length} of ${result.chains.length} chains read as not anchored.`,
    );
  }
  if (v !== 'trusted') lines.push(counts);
  if (!result.walk.endsAtNullCursor) {
    lines.push('The walk does NOT end at a null nextCursor, or shows a page missing, so no chain\'s tip is established and the result reads not anchored at best:');
    for (const reason of result.walk.incomplete) lines.push(`  - ${reason}`);
  } else {
    lines.push(result.walk.cursors === 'all'
      ? 'The walk ends at a null nextCursor, and the pages link by their cursors: the first was requested with none, each later one with the nextCursor of the page before it. The cursors are unsigned; a page removed with every cursor rewritten to hide it shows where something signed names what it held.'
      : 'The walk ends at a null nextCursor, and nothing in the pages shows one missing. The pages state no cursor they were requested with (a Server before 4.0.0), so a page missing before or between them shows only where something signed names what it held.');
  }
  for (const note of result.walk.notes) lines.push(`Walk note: ${note}`);
  if (slices.length > 0) {
    lines.push(`${slices.length} of ${result.chains.length} chains are held only in part (a slice reads not anchored at best; its entries and links are verified).`);
  }
  if (result.kind === 'schema-chain') {
    lines.push(`Schema chain: ${result.orgId === null ? 'the Server-wide registrations' : `org ${result.orgId}`} (${result.orgIdSource === 'signed' ? 'the org id the entries sign' : 'as the pages state it; no entry signs one'}), checkpoint key ${result.checkpointKey}.`);
  }
  lines.push(`Chains: ${chainsSummary(result.chains)}.`);
  if (result.kind === 'bulk') lines.push(`Chain set: ${chainSetSummary(result.chainSet)}`);
  lines.push(chainEndsLine(result.chains));
  if (result.kind === 'bulk') {
    const q = result.query;
    lines.push(
      q.established
        ? `Query: ${querySummary(q.filter)}, established by ${q.source === 'query_hash' ? 'the pages\' bulkExport.queryHash' : 'the walk\'s cursors'}.`
        : `Query: NOT established. ${q.detail}`,
    );
  }
  const listed = below.slice(0, LISTED);
  for (const c of listed) {
    lines.push(`  ${c.chainKey} positions ${c.firstPosition}-${c.lastPosition}, held ${c.extent === 'slice' ? 'in part' : 'whole'}, ${verdictWord(c.result.verdict)}: ${chainWhy(c)}`);
  }
  if (below.length > listed.length) lines.push(`  ...and ${below.length - listed.length} more; see result.chains.`);
  for (const f of result.findings.slice(0, LISTED)) lines.push(`Page finding: ${f.code}${f.page === 0 ? '' : ` on page ${f.page}`}: ${f.detail}`);
  if (result.findings.length > LISTED) lines.push(`  ...and ${result.findings.length - LISTED} more page findings; see result.findings.`);
  for (const f of keyTrust.findings) lines.push(`Key finding: ${f.code}${f.keyId ? ` (${f.keyId})` : ''}: ${f.detail}`);
  lines.push(...walkAnchorLines(result.anchors));
  lines.push(...capLines(result.capped));
  const unsignedPayload = result.unsignedProjectionFields.filter((f) => f.startsWith('payload.'));
  if (unsignedPayload.length > 0) {
    lines.push(`Note: ${unsignedPayload.length} payload field(s) (${unsignedPayload.join(', ')}) are written by the Server beside the signed statement and NOT signature-covered: a change to one is not detected. Every other payload field is held to the signed statement.`);
  }
  const t = result.readTime;
  lines.push(`Read time: ${readTimeSummary(t)}.`);
  if (t.detail !== null) lines.push(t.detail);
  if (result.kind === 'bulk') {
    const s = result.serverStatement.hashChainValid;
    const bad = s.filter((x) => x === false).length;
    lines.push(`Server statement (unsigned; beside the verdict, not part of it): hashChainValid ${bad === 0 ? `true on all ${s.length}` : `false on ${bad} of ${s.length}`} page${s.length === 1 ? '' : 's'}.`);
  } else {
    const s = result.serverStatement;
    lines.push(`Server statement (unsigned; beside the verdict, not part of it): chainIntegrity ${String(s.chainIntegrity)}${s.chainIntegrityReason !== null ? ` (${s.chainIntegrityReason})` : ''}, total ${String(s.total)}.`);
  }
  const cut = shortenedLine(shortened);
  if (cut !== null) lines.push(cut);
  lines.push(walkNextStep(result));
  return lines.join('\n');
}

/** How many chain ends a signed checkpoint holds, and how many the page content alone. */
function chainEndsLine(chains: readonly ExportChainResult[]): string {
  const signed = chains.filter((c) => c.heldTo.by === 'signed_checkpoint').length;
  const listed = chains.reduce((sum, c) => sum + c.heldTo.checkpoints.length, 0);
  return `Chain ends: each verified through the last position the walk holds; ${signed} of ${chains.length} held there by a signed checkpoint, ${chains.length - signed} by the page content` +
    (listed > 0 ? ` (${listed} listed checkpoint${listed === 1 ? '' : 's'} compared; result.chains[].heldTo gives each).` : ' (pass checkpoints, the pages of GET /v1/audit-vault/checkpoints, to hold a chain\'s end to a signed checkpoint).');
}

/** What the set of chains a bulk walk holds was held to. */
function chainSetSummary(set: VerifyBulkExportResult['chainSet']): string {
  const head = set.state === 'held_to_listing' && set.missing.length > 0
    ? `${set.missing.length} chain(s) a signed checkpoint inside the walk's query names are not in the walk (see the page findings). `
    : set.state === 'undecided'
      ? `NOT established: ${set.undecided.length} chain(s) the walk holds no entry of could not be placed inside or outside its query. `
      : '';
  return `${head}${set.detail}`;
}

function querySummary(filter: VerifyBulkExportResult['query']['filter']): string {
  if (filter === null) return 'unknown filter';
  return [
    filter.from !== null ? `from ${filter.from}` : null,
    filter.to !== null ? `to ${filter.to}` : 'no to bound',
    filter.recordId !== null ? `recordId ${filter.recordId}` : null,
    filter.agentId !== null ? `agentId ${filter.agentId}` : null,
  ].filter((x) => x !== null).join(', ');
}

/** A walk's anchor lines: the documents given, the read time they were judged through, where acknowledgements came from. */
function walkAnchorLines(anchors: WalkAnchorsReport): string[] {
  if (anchors.applicability === 'skipped_no_input') return [];
  const c = anchors.counts;
  const compared = c.agree + c.disagree + c.accounted;
  return [
    `Anchors: ${anchors.verdicts.length} document(s): agree ${c.agree}, disagree ${c.disagree}, accounted ${c.accounted}, not comparable ${c.notComparable}${compared === 0 ? '; none was compared with a chain, so this run holds nothing to the bucket' : ''}.`,
    anchors.judgedThroughIat === null
      ? '  Judged through: no page states its read time and none was given; an anchor at or below a chain\'s last entry held is judged, and one above it holds the walk at not anchored (pass exportDate, the time you read the last page, to judge it).'
      : `  Judged through: iat ${anchors.judgedThroughIat} (${iso(anchors.judgedThroughIat)}), from ${judgedThroughFrom(anchors.judgedThroughSource)}.`,
    `  Lost history: ${anchors.acknowledgements.detail}`,
    ...anchorVerdictLines(anchors.verdicts),
  ];
}

function judgedThroughFrom(source: WalkAnchorsReport['judgedThroughSource']): string {
  return source === 'pages' ? 'the latest page\'s own read time (exportMetadata.exportDate), less one second; it is unsigned, so an anchor above a chain\'s last entry set aside on it holds the walk at not anchored until exportDate is given'
    : source === 'exportDate' ? 'exportDate, less one second'
      : 'the checkpoint block';
}

/** Which source dated the walk, and the latest read time. */
function readTimeSummary(t: WalkResult['readTime']): string {
  if (t.exportDate === null) return 'none: no page states its read time (exportMetadata.exportDate) and exportDate was not given';
  const from = t.source === 'pages' ? 'each page read at its own exportMetadata.exportDate'
    : t.source === 'option' ? 'given as exportDate, for pages that state no read time'
      : t.source === 'checkpoint_evidence' ? 'the latest checkpointEvidence.evidenceReadAt the pages state, for pages that state no read time'
        : 'pages that state their read time read at it, and the rest dated by exportDate or the checkpoint block';
  return `${t.exportDate} (latest), ${from}`;
}

/** The one next step for a walk's result. */
function walkNextStep(result: WalkResult & { keyTrust: KeyTrustReport }): string {
  const keyTrust = result.keyTrust;
  const v = result.verdict;
  const path = result.kind === 'bulk' ? '/v1/audit-vault/export' : '/v1/audit-vault/schema-chain/export';
  const refetch =
    `fetch every page of the walk with agledger_api (method=GET, path=${path}, then params '{"cursor":"<nextCursor>"}' from each page until nextCursor is null; ` +
    'on a heldBack page wait retryAfterSeconds and send its nextCursor again), and call agledger_verify with the array of pages as export';
  if (v === 'failed') {
    const b = result.brokenAt;
    return b === undefined ? 'Next: report the walk as FAILED.' : `Next: ${suggestion(b.code)} Report the walk as FAILED until then.`;
  }
  if (v === 'unverifiable') {
    return 'Next: verify the same pages where the algorithm can be computed: call agledger_verify from an MCP server on a host whose runtime computes it, or run agledger-verify there. Do not report this as verified, nor as tampering.';
  }
  if (v === 'trusted') return 'Next: nothing further is needed for these pages; to hold one record\'s chain to the anchor bucket, verify its GET /v1/records/{id}/audit-export with anchorDocuments.';
  if (!result.valid && keyTrust.successorPins.length > 0) {
    return `Next: confirm the Server's current pin with its operator (the installer prints it); the key the pages name (${keyTrust.successorPins.join(', ')}) comes from the pages themselves. Then call agledger_verify again with trustAnchors set to the pin the operator confirms.`;
  }
  if (!result.valid) return 'Next: check with the operator that each trustAnchors digest is a vault key of the install that served these pages, and call agledger_verify again with the right one.';
  if (keyTrust.status === 'no_anchor') {
    return 'Next: call agledger_verify again with trustAnchors set to the sha256:<hex> digest of a vault key taken out of band (the installer prints the first vault key\'s; ask the operator).';
  }
  if (result.capped.some((c) => c.reason === 'read_time_not_given')) {
    return 'Next: call agledger_verify again with exportDate set to the time you read the last page (RFC 3339): an anchor or listed checkpoint signed after it is then set aside as newer than your read, and one signed before it above a chain\'s last entry fails.';
  }
  if (!result.walk.endsAtNullCursor || result.chains.some((c) => c.extent === 'slice')) {
    return `Next: to hold every chain whole, ${refetch}, with no from or to filter. A record's chain alone is verified whole from GET /v1/records/{id}/audit-export.`;
  }
  if (result.readTime.undated.length > 0 || result.chains.some((c) => c.result.keyTrust.status === 'no_anchored_signature')) {
    return `Next: wait for the batch heads (the Server's batch window), then ${refetch} and the same trustAnchors.`;
  }
  return 'Next: retire on the Server each classical key no history seal covers (its retirement from a process that signs with ML-DSA writes the seal), then fetch the walk again and verify it with the same trustAnchors.';
}

const VERDICT_ORDER: readonly string[] = ['failed', 'unverifiable', 'unanchored', 'trusted'];

/**
 * The walk's result with each list held to `RESULT_LIST_LIMIT` items.
 *
 * A bulk walk reports every chain it holds, and a result goes out twice (the
 * structured content and its text mirror), so a walk of 12,000 chains answered
 * with 76 MB. No agent can read that, and the client's stdio buffer rescans
 * all it holds on each chunk, so reading it took longer than verifying it.
 * `chains` and `anchors.verdicts` are cut after putting the worst first, so a
 * failure is left out only where more than the limit failed. What was cut is counted in `shortened`, keyed by
 * the list's path in the result.
 */
export function boundedWalkResult<T extends WalkResult>(result: T): { result: T; shortened: Record<string, ShortenedList> } {
  const shortened: Record<string, ShortenedList> = {};
  const rank = (c: ExportChainResult): number => VERDICT_ORDER.indexOf(c.result.verdict);
  const cut = (value: unknown, path: string): unknown => {
    if (Array.isArray(value)) {
      if (value.length <= RESULT_LIST_LIMIT) return value.map((v, i) => cut(v, `${path}[${i}]`));
      shortened[path] = { total: value.length, listed: RESULT_LIST_LIMIT };
      const items = path === 'chains' ? (value as ExportChainResult[]).toSorted((a, b) => rank(a) - rank(b))
        : path === 'anchors.verdicts' ? worstAnchorsFirst(value as AnchorVerdict[])
          : (value as unknown[]);
      return items.slice(0, RESULT_LIST_LIMIT).map((v, i) => cut(v, `${path}[${i}]`));
    }
    if (!isObject(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cut(v, path === '' ? k : `${path}.${k}`)]));
  };
  return { result: cut(result, '') as T, shortened };
}

/** The summary line on the lists `boundedWalkResult` cut, or null when it cut none. */
export function shortenedLine(shortened: Record<string, ShortenedList>): string | null {
  const lists = Object.entries(shortened);
  if (lists.length === 0) return null;
  const named = lists.slice(0, LISTED).map(([path, n]) => `result.${path} lists ${n.listed} of ${n.total}`).join('; ');
  return (
    `Lists shortened: ${named}${lists.length > LISTED ? `; and ${lists.length - LISTED} more lists (result.listsShortened)` : ''}. ` +
    'result.chains lists the worst verdicts first. The verdict and the counts above cover the whole walk. ' +
    'For every item, save the pages to files and run `agledger verify --json` or `agledger-verify --report-format json` on them.'
  );
}
