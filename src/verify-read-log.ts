/**
 * The org-read log as `agledger_verify` reads it: a signed tree head, an
 * inclusion proof against one, or pages of the two listings, verified with
 * verify-core's `verifyOrgReadCheckpoint`, `verifyOrgReadProof` and
 * `verifyOrgReadLog`, and worded as `agledger-verify` words them. The
 * summary leads with the verdict and ends with the next step.
 */
import {
  belowFloorNotice,
  orgReadDocumentKind,
  suggestion,
  uncomputableNote,
  unverifiableDetail,
  type OrgReadCheckpointReport,
  type VerifyOrgReadCheckpointResult,
  type VerifyOrgReadLogResult,
  type VerifyOrgReadProofResult,
} from '@agledger/verify-core';

export type ReadLogKind = 'org-read-checkpoint' | 'org-read-proof' | 'org-read-log';
export type ReadLogResult = VerifyOrgReadCheckpointResult | VerifyOrgReadProofResult | VerifyOrgReadLogResult;

/**
 * What a decoded `export` argument is to the read log: one tree head, or the
 * documents of a walk (pages of either listing, rows, tree heads, in any
 * order), or an inclusion proof given in the wrong place. Null when it is not
 * the read log at all.
 */
export type ReadLogInput =
  | { kind: 'checkpoint'; checkpoint: unknown }
  | { kind: 'walk'; entries: unknown[]; checkpoints: unknown[] }
  | { kind: 'proof' }
  | null;

export function readLogInput(value: unknown): ReadLogInput {
  const docs = Array.isArray(value) ? value : [value];
  if (docs.length === 0) return null;
  const kinds = docs.map((d) => orgReadDocumentKind(d));
  if (kinds.some((k) => k === null)) return null;
  if (kinds.includes('org-read-proof')) return { kind: 'proof' };
  if (!Array.isArray(value) && kinds[0] === 'org-read-checkpoint') return { kind: 'checkpoint', checkpoint: value };
  const entries = docs.filter((_, i) => kinds[i] === 'org-read-entries' || kinds[i] === 'org-read-entry');
  const checkpoints = docs.filter((_, i) => kinds[i] === 'org-read-checkpoints' || kinds[i] === 'org-read-checkpoint');
  return { kind: 'walk', entries, checkpoints };
}

/** The leaf `leaf` names: one row, or the row at the proof's index on a page of them; null when it is neither. */
export function orgReadLeafAt(value: unknown, leafIndex: unknown): unknown {
  const kind = orgReadDocumentKind(value);
  if (kind === 'org-read-entry') return value;
  if (kind !== 'org-read-entries') return null;
  const rows: unknown[] = Array.isArray(value) ? (value as unknown[]) : (value as { data: unknown[] }).data;
  return rows.find((r) => ((r as { leafIndex?: unknown }).leafIndex ?? (r as { leaf_index?: unknown }).leaf_index) === leafIndex) ?? null;
}

/** The option names verify-core's read-log prose uses, as this tool's arguments. */
export function readLogWording(text: string): string {
  return text.replaceAll('(publicKeys: the /v1/verification-keys document)', '(publicKeys: the GET /v1/verification-keys response)');
}

const STATE_WORDS: Record<OrgReadCheckpointReport['state'], string> = {
  verified: 'verified',
  unsigned: 'UNSIGNED, written before the install began signing; it holds nothing',
  failed: 'FAILED',
  not_checked: 'NOT CHECKED (this host could not compute its algorithm)',
};

function treeHeadLine(cp: OrgReadCheckpointReport): string {
  const cos = cp.cosignature;
  const cosign =
    cos.state === 'absent'
      ? 'no witness co-signature'
      : cos.state === 'verified'
        ? `witness co-signature verified (${String(cos.witnessKeyId)})`
        : cos.state === 'no_key'
          ? `witness co-signature by ${String(cos.witnessKeyId)} not checked (no cosignerKeys entry for it)`
          : cos.state === 'failed'
            ? `witness co-signature by ${String(cos.witnessKeyId)} FAILED`
            : `witness co-signature by ${String(cos.witnessKeyId)} NOT CHECKED (this host could not compute its algorithm)`;
  return `Tree head ${String(cp.id)} of org ${String(cp.orgId)}: size ${String(cp.treeSize)}, root ${String(cp.rootHash)}; signature ${STATE_WORDS[cp.state]}${cp.signingKeyId === null ? '' : ` under key ${cp.signingKeyId}`}; ${cosign}.`;
}

/**
 * The verdict in words, what was established, and the next step, for the
 * result's `summary`. Worded from the verdict and the reports only.
 */
export function readLogVerdictText(kind: ReadLogKind, result: ReadLogResult): string {
  const lines: string[] = [];
  const trust = result.keyTrust;
  const what = kind === 'org-read-checkpoint' ? 'the org-read tree head' : kind === 'org-read-proof' ? 'the org-read inclusion proof' : 'the org-read log';
  if (result.runtime !== undefined) {
    lines.push(`RUNTIME BELOW THE NODE.JS FLOOR. ${belowFloorNotice(result.runtime)} Do not report the result below as verified or as tampering.`);
  }
  const at = result.brokenAt;
  if (result.verdict === 'failed') {
    lines.push(at ? `Verdict: FAIL: ${at.code}. ${at.detail}` : 'Verdict: FAIL.');
    lines.push(`Verification FAILED: ${what} does not hold up.`);
    if (at?.code !== 'CHAIN_UNSUPPORTED_ALGORITHM') {
      const note = uncomputableNote(result.uncomputable);
      if (note !== '') lines.push(note);
    }
  } else if (result.verdict === 'unverifiable') {
    lines.push(`Verdict: COULD NOT VERIFY. ${unverifiableDetail(result.uncomputable)}`);
  } else if (result.verdict === 'trusted') {
    lines.push(`Verdict: PASS. Nothing failed, and every Server signature on ${what} was checked under a key the signed key statements link to a trust anchor you gave (${trust.anchors.join(', ')}).`);
  } else if (!result.valid) {
    lines.push(`Verdict: NOT ANCHORED. The trustAnchors (${trust.anchors.join(', ')}) reach no key that signed ${what}, and it verifies without them. NOT a trusted verdict.`);
  } else {
    lines.push(`Verdict: VERIFIED, NOT ANCHORED. Nothing failed, but this is NOT a trusted verdict: no trustAnchors were given, so the signing key was taken from publicKeys, which the Server serves.`);
  }

  if (kind === 'org-read-log') {
    const log = result as VerifyOrgReadLogResult;
    const l = log.leaves;
    lines.push(
      l.held === 0
        ? 'Leaves: none given.'
        : `Leaves: ${l.held} held, index ${String(l.firstIndex)} to ${String(l.lastIndex)}${l.fromZero ? '' : ', not from index 0, so no root was recomputed'}; ${log.fieldsBound ? 'each carried its envelope, and its columns are held to its signed claim' : 'a listing row carries no envelope, so only its leaf hash is bound to the tree; its other columns are bound to nothing signed'}.`,
    );
    for (const cp of log.checkpoints) lines.push(`${treeHeadLine(cp)} ${cp.detail}`);
    lines.push(`Held to: ${log.heldTo.by === 'signed_checkpoint' ? `signed tree head ${String(log.heldTo.checkpointId)} at size ${String(log.heldTo.treeSize)}` : 'the listing alone'}. ${log.heldTo.detail}`);
  } else {
    lines.push(treeHeadLine((result as VerifyOrgReadCheckpointResult).checkpoint));
  }
  if (kind === 'org-read-proof') {
    const proof = result as VerifyOrgReadProofResult;
    const leaf = proof.leaf;
    lines.push(
      `Leaf ${String(leaf.leafIndex)} (${String(leaf.leafHash)}): ${proof.inclusion === 'included' ? "included: the audit path walks it to the tree head's signed root" : 'NOT shown included'}; ` +
        (leaf.source === 'envelope'
          ? `taken from its envelope, signature ${leaf.signature}, columns ${leaf.fieldsBound ? 'held to its signed claim' : 'NOT bound'}.`
          : leaf.source === 'entry'
            ? 'taken from the listing row, whose other columns (record, reader, time, context) are bound to nothing signed, since the listing serves no envelope.'
            : 'taken from the proof alone; pass leaf to hold it to a row.'),
    );
  }
  for (const f of trust.findings) lines.push(`Key finding: ${f.code}${f.keyId ? ` (${f.keyId})` : ''}: ${f.detail}`);
  for (const f of result.findings.filter((x) => x !== at && x.detail !== at?.detail)) lines.push(`Finding: ${f.code}: ${f.detail}`);

  if (result.runtime !== undefined) {
    lines.push(`Next: run this MCP server on Node.js ${result.runtime.floor} or later and call agledger_verify again with the same documents.`);
  } else if (result.verdict === 'failed') {
    lines.push(`Next: ${at ? suggestion(at.code) : 'read result.findings.'}`);
  } else if (result.verdict === 'unverifiable') {
    const named = result.uncomputable.algorithms.flatMap((a) => (a.cause === 'host' && a.algorithm !== null ? [a.algorithm] : []));
    const where = named.length > 0 ? named.join(' and ') : 'the algorithm';
    lines.push(
      result.uncomputable.assumed === 'data-and-key-statements'
        ? `Next: pin the Server's current key of an algorithm this host computes (confirm it with the Server's operator) and call agledger_verify again with it in trustAnchors, or verify the same documents where ${where} can be computed (an MCP server on such a host, or agledger-verify there). The signatures this host refused were not verified: do not report this as verified or as a pass.`
        : `Next: verify the same documents where ${where} can be computed (an MCP server on such a host, or agledger-verify there). Do not report this as tampering, and do not report it as verified.`,
    );
  } else if (result.verdict === 'unanchored' && !result.valid) {
    lines.push('Next: check with the operator that each trustAnchors digest is a vault key of the install that served these documents, and call agledger_verify again with the right one.');
  } else if (result.verdict === 'unanchored') {
    lines.push("Next: call agledger_verify again with trustAnchors set to the sha256:<hex> digest of a vault key taken out of band (the installer prints the first vault key's; ask the operator).");
  } else if (kind === 'org-read-checkpoint') {
    lines.push('Next: to check that a read is in this tree head, fetch its proof (agledger_api GET /v1/audit/org-reads/checkpoints/{id}/proof with params {"leaf":<leafIndex>}) and call agledger_verify with this tree head as export, the proof as proof, and the row of GET /v1/audit/org-reads as leaf.');
  } else if (kind === 'org-read-log' && (result as VerifyOrgReadLogResult).heldTo.by === 'listing') {
    lines.push('Next: pass the listing pages from leaf index 0 together with the pages of GET /v1/audit/org-reads/checkpoints, so a signed root can be recomputed over them.');
  } else {
    lines.push('Next: report the verdict; nothing further is needed for these documents.');
  }
  return lines.join('\n');
}
