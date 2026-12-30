// `zod/v4`, the version-specific subpath, rather than bare `zod`. This package
// declares the same zod range `@modelcontextprotocol/server` does (^4.2.0), which
// is what lets npm install one shared copy. Two copies of zod mean two
// registries: `.describe()` and `.meta()` write into the registry rather than
// onto the schema, so the MCP library would render our tools against a registry
// that had never seen them, dropping every argument description and the type of
// every JSON-string argument. Nothing throws. `zod-integrity.ts` warns when a
// tree splits them anyway.
import { z } from 'zod/v4';
import { McpServer } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import {
  assertNotPinnedAndDistrusted,
  instantMs,
  parseDistrustedKeys,
  parseTrustAnchors,
  pinPredatesDetail,
  uncomputableNote,
  unverifiableDetail,
  belowFloorNotice,
  suggestion,
  verifyAuditExport,
  verifyPermitEvidence,
  isPermitExport,
  type PermitEvidence,
  verifyBulkExport,
  verifySchemaChainExport,
  verifyOrgReadCheckpoint,
  verifyOrgReadLog,
  verifyOrgReadProof,
  orgReadDocumentKind,
  type OrgReadCheckpointInput,
  type OrgReadProofInput,
  type VerifyOrgReadOptions,
  type AgentKeyEntry,
  type AgentPublicKeyJwk,
  type FederationKeyEntry,
  type FailureCode,
  type RecordAuditExportInput,
  type SuppliedKeyEntry,
  type VerifyExportOptions,
  type VerifyExportResult,
  type AnchorDocumentInput,
  type VaultCheckpointsPage,
} from '@agledger/verify-core';
import { ApiClient, QueryShapeError, type ApiResponse } from './api-client.js';
import {
  AgentKeysFileError,
  OidcCertCredential,
  OidcExchangeError,
  OidcTokenSourceError,
  type OidcCertCredentialOptions,
} from './credentials.js';
import { DelegationSource, DelegationSourceError, type DelegationSourceOptions } from './delegation.js';
import { describeError, fetchCause } from './errors.js';
import { SERVER_VERSION } from './version.js';
import { orgReadLeafAt, readLogInput, readLogVerdictText, readLogWording, type ReadLogKind, type ReadLogResult } from './verify-read-log.js';
import { DEFAULT_MAX_MESSAGE_MIB, MAX_MESSAGE_ENV } from './message-limit.js';
import { RESULT_LIST_LIMIT, anchorDocumentList, boundedWalkResult, capLines, capSummary, checkpointPageList, exportEvidenceLines, exportWalk, isNdjsonPage, walkVerdictText, walkWhat, type WalkResult } from './verify-walk.js';

export { SERVER_VERSION };

export interface AgledgerMcpServerOptions {
  /** An AGLedger API key. Exactly one of `apiKey` and `oidc` is required. */
  apiKey?: string;
  /**
   * Authenticate with a short-lived cert exchanged for a customer IdP token
   * (`POST /v1/auth/oidc/cert`). `getOidcToken` is called for every exchange
   * and must return a fresh token each time. Exactly one of `apiKey` and
   * `oidc` is required.
   */
  oidc?: OidcCertCredentialOptions;
  /**
   * The source of an RFC 8693 delegation token, sent as `AGLedger-On-Behalf-Of`
   * on the writes that seal a delegation when the agent acts for a person or another party. Never a
   * tool argument: the model can neither read nor choose it.
   */
  onBehalfOf?: DelegationSourceOptions;
  apiUrl?: string;
  /** Request timeout in milliseconds. Default 30000. */
  timeoutMs?: number;
}

const QUICKSTART = {
  description: 'To notarize your work, follow these steps in order:',
  steps: [
    { step: 1, action: 'List available Record types', method: 'GET', path: '/v1/schemas' },
    { step: 2, action: 'Get schema for your Record type', method: 'GET', path: '/v1/schemas/{type}' },
    { step: 3, action: 'Create a record', method: 'POST', path: '/v1/records' },
    { step: 4, action: 'Do your work, then submit a completion (only for a type with a completion phase; a notarize-only type terminalizes at RECORDED on create)', method: 'POST', path: '/v1/records/{id}/completions' },
  ],
} as const;

const DOCS = {
  description:
    'Most API responses carry nextSteps for self-guided workflow discovery; follow them when present ' +
    '(listings, the schema catalogue and the org listing carry none). ' +
    'Call GET /openapi.json (also exposed as the agledger://openapi resource) for the full route catalog, ' +
    'and GET /llms.txt (also exposed as the agledger://llms.txt resource) for the prose narrative ' +
    'written for agents: what the product is for, the vocabulary, and how the pieces fit together. ' +
    'Read llms.txt first if you are new to this API; read OpenAPI when you need exact routes.',
  openapi: '/openapi.json',
  openapiResource: 'agledger://openapi',
  // The API's agent-oriented narrative, advertised by discover and offered
  // through resources/list beside the OpenAPI spec.
  narrative: '/llms.txt',
  narrativeResource: 'agledger://llms.txt',
} as const;

// MCP spec 2025-06-18: structuredContent SHOULD also surface as content[]
// because most LLM-driven runtimes ignore structuredContent.
function mirrorContent(structured: unknown): CallToolResult['content'] {
  return [{ type: 'text', text: JSON.stringify(structured) }];
}

/**
 * Structured error for failures raised by this server (network, timeout, malformed input).
 * API-origin errors are forwarded verbatim without enrichment: a suggestion
 * the API returns reaches the agent as sent, and none is added when it returns none.
 */
function errorResult(
  message: string,
  code?: string,
  suggestion?: string,
  extra?: Record<string, unknown>,
): CallToolResult {
  const structuredContent: Record<string, unknown> = { error: true, message };
  if (code) structuredContent.code = code;
  if (suggestion) structuredContent.suggestion = suggestion;
  if (extra) Object.assign(structuredContent, extra);
  return {
    content: mirrorContent(structuredContent),
    structuredContent,
    isError: true,
  };
}

/** Cause codes that mean the Server's certificate was not accepted. */
const TLS_CAUSE = /^(CERT_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_|ERR_TLS_|ERR_SSL_|ERR_CERT)|HOSTNAME_MISMATCH/;

/** A request that never reached the API: the connection failed, so nothing was applied. */
function networkErrorResult(err: Error, sentKey: string | undefined): CallToolResult {
  const cause = fetchCause(err);
  const message = describeError(err);
  if (cause === 'ENOTFOUND') {
    return errorResult(message, 'NETWORK_ERROR', 'The API host does not resolve. Check the API URL for a typo, and that DNS can see it from this machine. Nothing was sent.');
  }
  if (cause === 'ECONNREFUSED') {
    return errorResult(message, 'NETWORK_ERROR', 'The host resolved but refused the connection. Check that the Server is running and the port in the API URL is right. Nothing was sent.');
  }
  if (cause !== undefined && TLS_CAUSE.test(cause)) {
    return errorResult(
      message,
      'NETWORK_ERROR',
      'The Server\'s TLS certificate was not accepted. Check the certificate chain, its expiry and that the host name matches the API URL. For a private certificate authority, start agledger-mcp with NODE_EXTRA_CA_CERTS=<path to the CA certificate>. Nothing was sent.',
    );
  }
  return errorResult(
    message,
    'NETWORK_ERROR',
    sentKey
      ? `Check that the API URL is correct. Try GET /health to verify connectivity. If the connection dropped after the request went out it may have been applied: retry with idempotencyKey "${sentKey}", never a new key.`
      : 'Check that the API URL is correct. Try GET /health to verify connectivity.',
    sentKey ? { idempotencyKey: sentKey } : undefined,
  );
}

/** GET a discovery document for a resource read; a failure throws with the status and the API's own detail, or the connection's cause. */
async function fetchDocument(client: ApiClient, path: string): Promise<unknown> {
  let response: ApiResponse;
  try {
    response = await client.request('GET', path);
  } catch (err) {
    throw new Error(`Failed to fetch ${path}: ${describeError(err)}`, { cause: err });
  }
  if (!response.ok) throw new Error(apiFailureText(path, response));
  return response.body;
}

/** What a failed fetch of a discovery document says: the status, then the API's own detail and recovery hint. */
function apiFailureText(path: string, response: ApiResponse): string {
  const body = response.body !== null && typeof response.body === 'object' ? (response.body as Record<string, unknown>) : {};
  const parts = [body.detail, body.message, body.recoveryHint].filter((v): v is string => typeof v === 'string' && v !== '');
  return `Failed to fetch ${path}: HTTP ${response.status}${parts.length > 0 ? `. ${parts.join(' ')}` : ''}`;
}

/**
 * The agent keys argument in every shape the agledger-verify and agledger
 * verify `--agent-keys` file takes: one JWK, a list of them, or a
 * `{keys:[...]}` JWK Set (the file AGLEDGER_AGENT_KEYS_FILE collects), as a
 * list. verify-core reads an entry that wraps its key as `{publicKeyJwk:{...}}`
 * by that key, validates each, and refuses a bad one with a TypeError.
 */
function agentKeyList(value: unknown): Array<AgentPublicKeyJwk | AgentKeyEntry> {
  if (Array.isArray(value)) return value as Array<AgentPublicKeyJwk | AgentKeyEntry>;
  if (value !== null && typeof value === 'object' && Array.isArray((value as { keys?: unknown }).keys)) {
    return (value as { keys: Array<AgentPublicKeyJwk | AgentKeyEntry> }).keys;
  }
  return [value as AgentPublicKeyJwk | AgentKeyEntry];
}

/**
 * The credential could not produce a bearer. This is a client-side failure (the
 * request never went out), so it is reported in the server's own error shape.
 * The exchange's refusal is carried as the Server sent it, scrubbed of any
 * token, and its recoveryHint is passed through rather than rewritten.
 */
function credentialErrorResult(err: unknown): CallToolResult | undefined {
  if (err instanceof OidcExchangeError) {
    return errorResult(
      err.message,
      err.code,
      err.recoveryHint ??
        'The OIDC cert exchange was refused. Check that the token source yields a current token from an issuer registered for agents on this Server.',
      err.status ? { status: err.status, response: err.body } : undefined,
    );
  }
  if (err instanceof DelegationSourceError) {
    return errorResult(
      err.message,
      err.code,
      'Fix the delegation source the server was started with (AGLEDGER_ON_BEHALF_OF_CMD or AGLEDGER_ON_BEHALF_OF_FILE); it must yield a current RFC 8693 token-exchange result token.',
    );
  }
  if (err instanceof AgentKeysFileError) {
    return errorResult(
      err.message,
      err.code,
      `Fix or move ${err.path} (named by AGLEDGER_AGENT_KEYS_FILE), or unset it and restart the server. Nothing was signed under the new cert.`,
    );
  }
  if (err instanceof OidcTokenSourceError) {
    return errorResult(
      err.message,
      err.code,
      'Fix the token source the server was started with (AGLEDGER_OIDC_TOKEN_CMD or AGLEDGER_OIDC_TOKEN_FILE); it must yield a current OIDC JWT on every call.',
    );
  }
  return undefined;
}

/**
 * A tool's input schema, refusing arguments it does not declare.
 *
 * zod's default object strips unknown keys, so `agledger_api` called with
 * `body` instead of `params` sent no payload at all and the agent read the
 * Server's "body must be object" as a payload problem. The object is loose so
 * the handler sees the stray key and can name it; `additionalProperties` is
 * then dropped from the published schema, which is what it said before. JSON
 * Schema reads an absent `additionalProperties` as "allowed", same as the `{}`
 * a loose object would publish, and Gemini's function-call grammar rejects
 * the keyword outright. `tests/tool-schema.test.ts` asserts the published
 * document.
 */
function toolInput<S extends z.ZodRawShape>(shape: S) {
  return z.looseObject(shape).meta({ additionalProperties: undefined });
}

function unknownArgumentResult(
  tool: string,
  shape: z.ZodRawShape,
  args: Record<string, unknown>,
  hint?: string,
): CallToolResult | undefined {
  const declared = Object.keys(shape);
  const unknown = Object.keys(args).filter((k) => !declared.includes(k));
  if (unknown.length === 0) return undefined;
  const names = unknown.map((k) => `\`${k}\``).join(', ');
  const accepted = declared.length ? declared.map((k) => `\`${k}\``).join(', ') : 'no arguments';
  return errorResult(
    `${tool} does not take ${unknown.length === 1 ? 'the argument' : 'the arguments'} ${names}. It accepts ${accepted}.`,
    'UNKNOWN_ARGUMENT',
    `${hint ? `${hint} ` : ''}Call ${tool} again with only the arguments it declares.`,
    { unknownArguments: unknown, acceptedArguments: declared },
  );
}

// Free-form object fields are declared as `string` on the wire so Gemini's
// function-call grammar (a strict OpenAPI 3.0 subset that rejects
// `additionalProperties` and properties-less OBJECT) can emit them. The
// transform keeps the door open for object-native runtimes (Claude Desktop,
// ChatGPT MCP) that pass a native object; it re-stringifies before validation,
// then the handler JSON.parses uniformly.
//
// Deliberately NOT `z.preprocess`, which published these fields as optional
// even when they were required. Tool schemas are rendered with
// `toJSONSchema(..., { io: 'input' })`, which builds `required` from each
// field's `_zod.optin`. `z.preprocess` types its input as `unknown`, which
// subsumes `undefined`, so it sets `optin: 'optional'` and the field drops out
// of `required`. `agledger_verify` published no `required` array at all, which
// told every client its one mandatory argument was optional. Piping an explicit
// `unknown` through the transform leaves `optin` unset, so required-ness is
// reported correctly; `.meta` carries the wire type, which is otherwise the
// empty schema. `tests/tool-schema.test.ts` locks all of it.
const jsonStringField = z
  .unknown()
  .transform((v) => (v !== null && typeof v === 'object' ? JSON.stringify(v) : v))
  .pipe(z.string())
  .meta({ type: 'string' });

type ParsedJson<T> = { ok: true; value: T } | { ok: false; error: CallToolResult };

/**
 * Decode a JSON-encoded argument that must be an object, or, with
 * `allowArray`, an object or array (`agledger_verify.publicKeys`, which accepts
 * verify-core's `SuppliedKeyEntry[]` polymorphism). Strings, numbers, booleans
 * and null fail loudly.
 */
function parseJsonObject(value: string, fieldName: string): ParsedJson<Record<string, unknown>>;
function parseJsonObject(
  value: string,
  fieldName: string,
  options: { allowArray: true },
): ParsedJson<Record<string, unknown> | unknown[]>;
function parseJsonObject(
  value: string,
  fieldName: string,
  options?: { allowArray: true },
): ParsedJson<Record<string, unknown> | unknown[]> {
  const allowArray = options?.allowArray === true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (err) {
    return {
      ok: false,
      error: errorResult(
        `Argument \`${fieldName}\` is not valid JSON: ${describeError(err)}`,
        'INVALID_JSON',
        allowArray
          ? `Pass \`${fieldName}\` as a JSON-encoded string (e.g. '{"key":"value"}' or '[{"keyId":"k1","publicKey":"..."}]') or as a native object/array.`
          : `Pass \`${fieldName}\` as a JSON-encoded string (e.g. '{"key":"value"}') or as a native object.`,
      ),
    };
  }
  if (parsed === null || typeof parsed !== 'object' || (!allowArray && Array.isArray(parsed))) {
    return {
      ok: false,
      error: errorResult(
        allowArray
          ? `Argument \`${fieldName}\` must decode to a JSON object or array.`
          : `Argument \`${fieldName}\` must decode to a JSON object.`,
        'INVALID_JSON',
        allowArray
          ? `Pass \`${fieldName}\` as a JSON object (\`{keyId: spkiBase64, ...}\`) or array (\`[{keyId, publicKey}, ...]\`).`
          : `Pass \`${fieldName}\` as a JSON object, e.g. '{"key":"value"}'.`,
      ),
    };
  }
  return { ok: true, value: parsed as Record<string, unknown> | unknown[] };
}

/**
 * Accept the raw `GET /v1/verification-keys` response shape. That endpoint
 * returns an envelope `{ data: [{ keyId, publicKey, ... }], canonicalization, ... }`,
 * not the bare array verify-core expects. An MCP agent's natural flow gets the
 * envelope straight from `agledger_api` and has no `.data[]`-extraction step,
 * so unwrap `.data` here. A
 * bare `[{keyId, publicKey}]` list or a `{keyId: base64}` map passes through
 * untouched; verify-core then validates the shape and throws on anything else.
 */
function unwrapVerificationKeys(
  raw: Record<string, unknown> | unknown[],
): Record<string, string> | ReadonlyArray<SuppliedKeyEntry> {
  if (!Array.isArray(raw) && Array.isArray((raw as { data?: unknown }).data)) {
    return (raw as { data: ReadonlyArray<SuppliedKeyEntry> }).data;
  }
  return raw as Record<string, string> | ReadonlyArray<SuppliedKeyEntry>;
}

/**
 * A note that tells the reader to pin a key names a key the export itself
 * carries, and an export re-signed under someone else's keys names theirs, so
 * the summary adds that the key is confirmed with the operator first.
 */
function confirmBeforePinning(detail: string): string {
  return /\bPin sha256:[0-9a-f]{64}\b/.test(detail)
    ? `${detail} That key is named by the export: confirm it is the Server's pin with its operator before pinning it.`
    : detail;
}

/**
 * The verdict as text plus the next step, carried as the result's `summary`,
 * worded as the other verifiers word their headlines. Worded
 * from `valid` and `keyTrust.status` only: an applicability flag says a check
 * ran, never that it passed, so no sentence here claims agreement on anything
 * but the verdict. An unanchored result never reads as a pass.
 */
/** The permit in one line: its consistency, and its status where the export establishes one. */
function permitSummaryLine(permit: PermitEvidence): string {
  const overall = permit.overall === 'consistent'
    ? 'the entries hold to each other'
    : permit.overall === 'inconsistent' ? `INCONSISTENT (${permit.failedChecks.join(', ')} failed)` : 'NOT PROVEN (the chain under the entries is not established)';
  if (permit.status !== null) return `Permit: ${overall}; status ${permit.status}.`;
  if (permit.lastEntryStatus === null) return `Permit: ${overall}.`;
  return `Permit: ${overall}; ${permit.lastEntryStatus} at the last entry this export holds, and a later entry (a revocation, say) is not ruled out. ` +
    'For its status, call agledger_verify again with expectedEntryCount set to the number of entries the Server reports for the record.';
}

function verifyVerdictText(result: VerifyExportResult, permit: PermitEvidence | null = null): string {
  const trust = result.keyTrust;
  const verdict = result.verdict;
  const lines: string[] = [];
  // A permit whose chain verifies and whose entries do not hold to each other.
  const permitChecksFailed = permit?.failedChecks.filter((name) => name !== 'chain_intact') ?? [];
  if (permit !== null && verdict === 'failed' && permit.chain.verdict !== 'failed') {
    return [
      `Verdict: FAIL. What the entries say about the permit does not hold: ${permitChecksFailed.join(', ')} failed. The signatures and the chain's links verify, which is what an export written by a holder of the vault key looks like.`,
      ...permit.checks.filter((c) => c.outcome === 'failed').map((c) => `${c.name}: ${c.detail}`),
      permitSummaryLine(permit),
      'Next: do not act on this permit. Read result.permit.checks, and compare with GET /v1/records/{id}/permit-evidence on the Server.',
    ].join('\n');
  }
  // A Node.js older than the floor does not compute ML-DSA: whatever follows
  // was reached on a runtime whose verdict nobody should act on, so that
  // comes first.
  if (result.runtime !== undefined) {
    lines.push(
      `RUNTIME BELOW THE NODE.JS FLOOR. ${belowFloorNotice(result.runtime)} Do not report the result below as verified or as tampering. Next: run this MCP server on Node.js ${result.runtime.floor} or later and call agledger_verify again with the same export.`,
    );
  }
  if (verdict === 'failed') {
    // verify-core names the first failure that is not a check this host or
    // build could not compute; those are summed up on their own line.
    const at = result.brokenAt;
    lines.push(
      at
        ? `Verdict: FAIL at position ${at.position}: ${at.code}.${at.detail ? ` ${at.detail}` : ''}`
        : 'Verdict: FAIL.',
    );
    lines.push('Verification FAILED: the chain or the key statements do not hold up.');
    if (at?.code !== 'CHAIN_UNSUPPORTED_ALGORITHM') {
      const note = uncomputableNote(result.uncomputable);
      if (note !== '') lines.push(note);
    }
    for (const f of trust.findings) {
      lines.push(`Key finding: ${f.code}${f.keyId ? ` (${f.keyId})` : ''}: ${f.detail}`);
    }
    if (at) lines.push(`Next: ${suggestion(at.code)}`);
  } else if (verdict === 'unverifiable') {
    // It would be valid had the checks this host refused, under algorithms
    // the verifier supports, verified: nothing was refuted, nothing was
    // verified. A finding that is not itself such a check follows from one,
    // and is listed as such. With no trust anchor this host computes, the key
    // statements this host could not check were assumed too, so the result
    // reads the same for a forgery: it claims nothing about what was found.
    const statementsAssumed = result.uncomputable.assumed === 'data-and-key-statements';
    const restsOn = statementsAssumed ? 'rests on key statements this host could not check' : 'follows from the checks this host could not compute';
    lines.push(`Verdict: COULD NOT VERIFY. ${unverifiableDetail(result.uncomputable)}`);
    for (const f of trust.findings) {
      lines.push(`${statementsAssumed ? 'Rests on key statements this host could not check' : 'Follows from the checks this host could not compute'}: ${f.code}${f.keyId ? ` (${f.keyId})` : ''}: ${f.detail}`);
    }
    if (result.brokenAt) {
      lines.push(
        result.brokenAt.code === 'CHAIN_UNSUPPORTED_ALGORITHM'
          ? `First not computed: position ${result.brokenAt.position}, ${result.brokenAt.code}.`
          : `First failure: position ${result.brokenAt.position}, ${result.brokenAt.code}, which ${restsOn}.`,
      );
    }
    // The verdict rests on at least one algorithm this host refused.
    const named = result.uncomputable.algorithms.flatMap((a) => (a.cause === 'host' && a.algorithm !== null ? [a.algorithm] : []));
    const where = named.length > 0 ? named.join(' and ') : 'the algorithm';
    lines.push(
      statementsAssumed
        ? `Next: pin the Server's current key of an algorithm this host computes (confirm it with the Server's operator) and call agledger_verify again with it in trustAnchors, or verify the same export where ${where} can be computed: ` +
            'call agledger_verify from an MCP server on a host whose runtime computes it, or run agledger-verify there. ' +
            'The signatures this host refused were not verified: do not report this as verified or as a pass.'
        : `Next: verify the same export where ${where} can be computed: ` +
            'call agledger_verify from an MCP server on a host whose runtime computes it, or run agledger-verify there. ' +
            'Do not report this as tampering, and do not report it as verified.',
    );
  } else if (verdict === 'trusted') {
    lines.push(
      `Verdict: PASS. Nothing failed, and every signature was checked under a key the signed key statements ` +
        `link to a trust anchor you gave (${trust.anchors.join(', ')}). ` +
        `${result.verifiedEntries}/${result.totalEntries} entries verified.`,
    );
  } else if (result.valid && result.capped.length > 0 && trust.status === 'walked') {
    lines.push(`Verdict: VERIFIED, NOT ANCHORED. Nothing failed, but this is NOT a trusted verdict: ${capSummary(result.capped)}`);
    lines.push('Next: call agledger_verify again with exportDate set to the time you read this export (RFC 3339): an anchor signed after it is then set aside as newer than your read, and one signed before it above the last entry fails ANCHOR_CHAIN_CUT.');
  } else if (result.valid && result.historySeal.unsealedKeys.length > 0) {
    const keys = result.historySeal.unsealedKeys;
    lines.push(
      'Verdict: VERIFIED, NOT ANCHORED. Nothing failed, but this is NOT a trusted verdict: the trustAnchors ' +
        `(${trust.anchors.join(', ')}) reach an ML-DSA key, and ${result.historySeal.unsealed} of ${result.totalEntries} ` +
        'entries are signed by an Ed25519, ES256 or ES384 key that no history seal covers, so they rest on their ' +
        'classical signatures alone.',
    );
    for (const k of keys) lines.push(`Unsealed key ${k.keyId}: ${k.detail}`);
    lines.push(
      `Next: retire ${keys.length === 1 ? `key ${keys[0]?.keyId}` : `keys ${keys.map((k) => k.keyId).join(', ')}`} on the Server ` +
        '(its retirement from a process that signs with ML-DSA writes the history seal), then export the record again ' +
        '(agledger_api GET /v1/records/{id}/audit-export) and call agledger_verify on the new export with the same trustAnchors.',
    );
  } else if (!result.valid && trust.successorPins.length > 0) {
    // The pin is a classical key from before the Server moved to ML-DSA, and
    // with the keys it handed over to pinned as well nothing fails: the
    // findings are what an old pin produces, and are listed as such.
    lines.push(`Verdict: NOT ANCHORED. ${pinPredatesDetail(trust.successorPins)}`);
    for (const f of trust.findings) {
      lines.push(`From the old pin: ${f.code}${f.keyId ? ` (${f.keyId})` : ''}: ${f.detail}`);
    }
    if (result.brokenAt) {
      lines.push(`From the old pin: ${result.brokenAt.code} at position ${result.brokenAt.position}.`);
    }
    lines.push(
      'Next: confirm the Server\'s current pin with its operator (the installer prints it). The key this export names ' +
        `(${trust.successorPins.join(', ')}) comes from the export itself, so do not pin it on the export's word. ` +
        'Then call agledger_verify again with trustAnchors set to the pin the operator confirms.',
    );
  } else if (!result.valid) {
    lines.push(
      `Verdict: NOT ANCHORED. The trustAnchors (${trust.anchors.join(', ')}) reach none of the signing keys in this ` +
        'export, so every signed entry reads CHAIN_SIGNING_KEY_UNANCHORED, but the export verifies without them: ' +
        'nothing in it fails on its own. This is the result for an export from another Server than the one pinned, ' +
        'and equally for one re-signed wholesale under keys of its own. NOT a trusted verdict.',
    );
    lines.push(
      'Next: check with the operator that each trustAnchors digest is a vault key of the install that wrote this ' +
        'export, and call agledger_verify again with the right one.',
    );
  } else if (trust.status === 'no_anchored_signature') {
    lines.push(
      'Verdict: VERIFIED, NOT ANCHORED. Nothing failed, but this is NOT a trusted verdict: the trustAnchors ' +
        `(${trust.anchors.join(', ')}) were walked, but no signature here verified under a key they anchor. ` +
        'An entry that carries no signature says nothing about who wrote it.',
    );
    lines.push(
      'Next: if the entries are signed, check that each trustAnchors digest is a vault key of the install that wrote ' +
        'this export (ask the operator). An export with no signed entry cannot be anchored.',
    );
  } else {
    lines.push(
      'Verdict: VERIFIED, NOT ANCHORED. Nothing failed, but this is NOT a trusted verdict: no trustAnchors were ' +
        'given, so every signing key was taken on the word of the export itself, and a key planted on the ' +
        'Server alone would verify.',
    );
    lines.push(
      'Next: call agledger_verify again with trustAnchors set to the sha256:<hex> digest of a vault key taken out of ' +
        'band (the installer prints the first vault key\'s; ask the operator). ' +
        (trust.anchoredFrom
          ? `The export names its Server's key as ${trust.anchoredFrom}; that is the export's own claim and is not an anchor.`
          : 'The export names no Server key.'),
    );
  }
  for (const n of trust.notes) {
    lines.push(`Key note: ${n.keyId ? `(${n.keyId}) ` : ''}${confirmBeforePinning(n.detail)}`);
  }
  const { skipped, pending } = result.signatureCoverage;
  if (result.valid && pending > 0) {
    lines.push(
      `${pending} of ${result.totalEntries} entries were written just before this export and no signed batch head covers them yet, so they are NOT verified. ` +
        'Next: export the record again (agledger_api GET /v1/records/{id}/audit-export) and call agledger_verify on the new export.',
    );
  }
  if (result.valid && skipped > 0) {
    lines.push(
      `${skipped} of ${result.totalEntries} entries carry no signature, so they are covered by the hash chain only.`,
    );
  }
  if (result.valid && result.historySeal.sealed > 0) {
    lines.push(
      `${result.historySeal.sealed} of ${result.totalEntries} entries are signed by an Ed25519, ES256 or ES384 key and sit at or below ` +
        "the record chain's tip in the history seal an ML-DSA key signed at that key's retirement.",
    );
  }
  const { present, verified } = result.agentSignatures;
  if (present > verified) {
    lines.push(
      `${present - verified} of ${present} agent signatures were not checked: pass agentKeys with the agents' cert public keys to re-verify them.`,
    );
  }
  lines.push(entryCountLine(result.entryCount, result.totalEntries, result.checkpointEvidence));
  lines.push(...checkpointLines(result));
  lines.push(...peerMessageLines(result.federationWire));
  lines.push(...evidenceLines(result.evidenceBinding));
  lines.push(...exportEvidenceLines(result));
  lines.push(...capLines(result.capped));
  if (permit !== null) lines.push(permitSummaryLine(permit));
  return lines.join('\n');
}

/**
 * The embedded checkpoint and the Receipts, when the export carries them. The
 * checkpoint is signed, so it holds the chain's length where the stated counts
 * cannot.
 */
export function checkpointLines(result: Pick<VerifyExportResult, 'checkpointEvidence' | 'receipts'>): string[] {
  const lines: string[] = [];
  const cp = result.checkpointEvidence;
  if (cp.state === 'verified') lines.push(`Checkpoint: the signed checkpoint at position ${cp.position} verified; the chain is held to it.`);
  else if (cp.state === 'unsigned') lines.push(`Checkpoint: unsigned, at position ${cp.position}, written before the install began signing.`);
  else if (cp.state === 'accounted') lines.push(`Checkpoint: at position ${cp.position}, signed by a key distrustedKeys sets aside; not evidence.`);
  else if (cp.state === 'failed') lines.push(`Checkpoint: at position ${cp.position}, failed (see brokenAt).`);
  if (result.receipts.present > 0) lines.push(`Receipts: ${result.receipts.verified}/${result.receipts.present} verified.`);
  return lines;
}

/**
 * What the export's entry count was held to. A chain cut from the end still
 * verifies entry by entry, so the report names the stated count, if any, that
 * stood behind the number of entries it verified.
 */
export function entryCountLine(
  count: { expectedEntries: number | null; statedEntries: number | null },
  held?: number,
  checkpoint?: Pick<VerifyExportResult['checkpointEvidence'], 'state' | 'position'>,
): string {
  // Only a signed checkpoint holds a count; the export's own expectedEntries is unsigned.
  if (checkpoint?.state === 'verified' && checkpoint.position !== null && held !== undefined) {
    return held < checkpoint.position
      ? `Entry count: ${held} where the signed checkpoint at position ${checkpoint.position} anchors ${checkpoint.position}.`
      : `Entry count: at least ${checkpoint.position}, held by the signed checkpoint at position ${checkpoint.position}; ${held - checkpoint.position} here newer than it. A checkpoint is a floor: entries written after the last one here are not ruled out.`;
  }
  const hold = 'Hold it to a count you took out of band with expectedEntryCount.';
  if (count.expectedEntries !== null) {
    const unheld = checkpoint?.state === 'failed' ? `the checkpoint here at position ${checkpoint?.position ?? '?'} failed` : 'no signed checkpoint here holds the count';
    return held !== undefined && held < count.expectedEntries
      ? `Entry count: ${held} where the export states expectedEntries ${count.expectedEntries}, unsigned: ${unheld}.`
      : `Entry count: ${held ?? 'the chain'}; the export states expectedEntries ${count.expectedEntries}, unsigned: ${unheld}, so a chain cut from the end with it edited would pass. ${hold}`;
  }
  if (count.statedEntries !== null) {
    return held !== undefined && held < count.statedEntries
      ? `Entry count: ${held} where the export states ${count.statedEntries}; it names no checkpoint for this record yet.`
      : `Entry count: ${held ?? 'the chain'}, as the export states, unsigned; it names no checkpoint for this record yet, so a chain cut from the end with the count edited would pass. ${hold}`;
  }
  return `Entry count: the file's own; the export states no count and names no checkpoint, so a chain cut from the end would pass. ${hold}`;
}

/**
 * The summary lines on the evidence bodies an `?evidence=true` export
 * inlines, each re-bound to the hash its entry signs. Silent when every one
 * re-bound, or when the export carries none.
 */
export function evidenceLines(counts: { present: number; verified: number; clientHashed: number; failed: number }): string[] {
  const lines: string[] = [];
  if (counts.failed > 0) {
    lines.push(`${counts.failed} of ${counts.present} inlined evidence bodies failed CHAIN_EVIDENCE_BINDING_MISMATCH: they do not hash to the evidenceHash or payloadHash their entry signs.`);
  }
  if (counts.clientHashed > 0) {
    lines.push(`${counts.clientHashed} of ${counts.present} inlined evidence bodies are on an encrypted-mode completion, whose signed hash covers a cleartext the export does not carry, so they were not re-bound: decrypt and hash them yourself.`);
  }
  return lines;
}

/**
 * The summary lines on the sealed federation messages. `failed` ones failed a
 * check (a key given for the hub that did not match among them); the rest of
 * the unverified ones came from a hub no key was given for.
 */
export function peerMessageLines(wire: { present: number; verified: number; failed: number; afterRetirement: number }): string[] {
  const lines: string[] = [];
  if (wire.afterRetirement > 0) {
    lines.push(
      `${wire.afterRetirement} of ${wire.present} sealed peer messages the peer signed under a key it had already retired: in order when the receiver's federation.peer_revoked audit entry for the peer comes after them.`,
    );
  }
  if (wire.failed > 0) {
    lines.push(`${wire.failed} of ${wire.present} sealed peer messages failed CHAIN_FEDERATION_WIRE_INVALID.`);
  }
  const noKey = wire.present - wire.verified - wire.failed;
  if (noKey > 0) {
    lines.push(
      `${noKey} of ${wire.present} sealed peer messages were hashed and matched to their entry but their peer signature was not checked: pass federationKeys with each sending hub's federation key to re-verify them.`,
    );
  }
  return lines;
}

/**
 * Every code `agledger_verify` can report on an audit export or a walk, named
 * in its description so a model can branch on them. `ExportCodesMissing`
 * below makes the compiler fail when verify-core adds a code under a prefix an
 * export or a walk reports that this list does not carry. The CHECKPOINT_*
 * codes listed are the ones an export's embedded checkpoint and coverage
 * fields report; CHECKPOINT_ACCOUNTED_* and the TENANT_* and FEDERATION_KEY_*
 * codes are dump-verifier codes. KEY_* are findings on the signed key
 * statements, reported at position 0 when trustAnchors are given.
 */
const EXPORT_FAILURE_CODES = [
  'CHAIN_HASH_MISMATCH',
  'CHAIN_LINK_BROKEN',
  'CHAIN_GENESIS_INVALID',
  'CHAIN_POSITION_GAP',
  'CHAIN_MALFORMED_ENTRY',
  'CHAIN_COSE_DECODE_FAILED',
  'CHAIN_COSE_HEADER_MISMATCH',
  'CHAIN_PAYLOAD_BINDING_MISMATCH',
  'CHAIN_OIDC_ACTOR_MISMATCH',
  'CHAIN_SIGNATURE_INVALID',
  'CHAIN_SIGNATURE_MISSING_KEY',
  'CHAIN_ENTRY_UNSIGNED',
  'CHAIN_KEY_POLICY_VIOLATION',
  'CHAIN_KEY_EXPIRED',
  'CHAIN_KEY_NOT_YET_ACTIVE',
  'CHAIN_ALG_MISMATCH',
  'CHAIN_SIGNING_KEY_DRIFT',
  'CHAIN_ACTOR_ATTRIBUTION_MISMATCH',
  'CHAIN_AGENT_SIGNATURE_INVALID',
  'CHAIN_FEDERATION_WIRE_INVALID',
  'CHAIN_EVIDENCE_BINDING_MISMATCH',
  'CHAIN_UNSUPPORTED_ALGORITHM',
  'CHAIN_SIGNING_KEY_UNANCHORED',
  'KEY_STATEMENT_INVALID',
  'KEY_CLOSURE_INVALID',
  'CHAIN_KEY_WINDOW_DRIFT',
  'UNSUPPORTED_FORMAT',
  'CHAIN_EMPTY',
  'CHECKPOINT_ROW_MISSING',
  'CHECKPOINT_HASH_MISMATCH',
  'CHECKPOINT_CLAIM_MISMATCH',
  'CHECKPOINT_SIGNATURE_INVALID',
  'CHECKPOINT_UNSIGNED',
  'CHECKPOINT_KEY_UNANCHORED',
  'CHECKPOINT_KEY_NOT_YET_ACTIVE',
  'CHECKPOINT_KEY_EXPIRED',
  'RECEIPT_INVALID',
  'CHECKPOINT_COVERAGE_MISMATCH',
  'REWIND_ACKNOWLEDGEMENT_INVALID',
  'ANCHOR_CHAIN_CUT',
  'ANCHOR_CHAIN_REWRITTEN',
  'ANCHOR_FORK',
  'CONTENT_BINDING_MALFORMED',
  'CONTENT_HASH_MISMATCH',
  'CONTENT_FIELD_DRIFT',
  'CONTENT_ROW_UNSIGNED',
  'BATCH_UNATTESTED',
  'BATCH_LEAF_MISMATCH',
  'BATCH_HEAD_INVALID',
  'HISTORY_SEAL_INVALID',
  'HISTORY_SEAL_EXCEEDED',
  'HISTORY_SEAL_MISSING_CHAIN',
  'EXPORT_PAGE_CONFLICT',
  'EXPORT_READ_TIME_INVALID',
] as const satisfies readonly FailureCode[];

// CHAIN_ISSUER_CHANGE_UNEXPLAINED needs the platform-ops chain, which only a
// vault dump carries.
type ExportCodesMissing = Exclude<
  Extract<
    FailureCode,
    | `CHAIN_${string}`
    | `KEY_${string}`
    | `ANCHOR_${string}`
    | `CONTENT_${string}`
    | `BATCH_${string}`
    | `HISTORY_SEAL_${string}`
    | `REWIND_${string}`
    | `EXPORT_${string}`
    | 'UNSUPPORTED_FORMAT'
    | 'RECEIPT_INVALID'
    | 'CHECKPOINT_COVERAGE_MISMATCH'
  >,
  (typeof EXPORT_FAILURE_CODES)[number] | 'CHAIN_ISSUER_CHANGE_UNEXPLAINED'
>;
// Resolves to `true` only when nothing is missing; otherwise the assignment
// fails and the error names the missing code.
const exportCodesComplete: [ExportCodesMissing] extends [never] ? true : ExportCodesMissing = true;
void exportCodesComplete;

const WALK_SUGGESTION =
  'Fetch every page of the walk with agledger_api (method=GET, path=/v1/audit-vault/export or /v1/audit-vault/schema-chain/export, ' +
  'then params \'{"cursor":"<nextCursor>"}\' from each page until nextCursor is null) and pass the array of response bodies as the `export` argument.';

const DISCOVER_ARGS = {} satisfies z.ZodRawShape;

const API_ARGS = {
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).describe('HTTP method'),
  path: z
    .string()
    .describe('API path starting with / (e.g. /v1/records, /v1/schemas, /v1/records/{id}/completions)'),
  params: jsonStringField
    .optional()
    .describe(
      'Request parameters as a JSON-encoded string, e.g. \'{"type":"notarize-generic-v1","criteria":{"summary":"..."}}\'. ' +
        'For GET/DELETE: becomes query parameters. For POST/PUT/PATCH: becomes the JSON body. ' +
        'The body is not type-coerced, so write each value as the type the schema declares. ' +
        'Identifier fields (externalTaskId, correlationId, platformRef, projectRef, publisher) are ' +
        'strings even when the identifier is all digits: send "4821", not 4821. ' +
        'Native JSON objects are also accepted for compatibility.',
    ),
  idempotencyKey: z
    .string()
    .max(256)
    .optional()
    .describe(
      'Optional dedup key for POST calls, max 256 characters. Ignored on other methods. ' +
        'One is generated per call when you omit it, so a single call is already replay-safe. ' +
        'Pass your own only when you are retrying a call that may have already reached the ' +
        'Server (a timeout, a dropped connection): reuse the exact key from the first attempt ' +
        'and the Server returns the original result instead of notarizing the work twice. ' +
        'A key is bound to method, route, and body, so a retry that changes the body is ' +
        'rejected with 400 rather than silently replaying the old response.',
    ),
} satisfies z.ZodRawShape;

const VERIFY_ARGS = {
  export: jsonStringField.describe(
    'What to verify, as a JSON-encoded string (native JSON is also accepted): a record\'s audit export ' +
      '(the response body from GET /v1/records/{id}/audit-export), or a walk of GET /v1/audit-vault/export ' +
      'or GET /v1/audit-vault/schema-chain/export: a JSON array of the pages of one query, the last with a ' +
      'nextCursor of null, each page the response body as fetched (or the NDJSON text of a ?format=ndjson page). ' +
      'One page alone is read as a walk of one page. The pages may come in any order: verify-core puts them in walk order ' +
      'by what they hold. The whole call is one message, at most ' + DEFAULT_MAX_MESSAGE_MIB + ' MiB unless the server was started with ' +
      '--max-message-mib or ' + MAX_MESSAGE_ENV + '; a walk too large for it is verified with agledger-verify or agledger verify on its page files. ' +
      'Or the org-read log: one tree head (an item of GET /v1/audit/org-reads/checkpoints, or the cosign response), ' +
      'or a JSON array of pages of GET /v1/audit/org-reads and of GET /v1/audit/org-reads/checkpoints, in any order.',
  ),
  publicKeys: jsonStringField
    .optional()
    .describe(
      'Optional signing keys you supply. Accepts any of these as a JSON-encoded ' +
        'string (or a native object/array): a compact map ' +
        '\'{"key-1":"MIIKMjALBglghkgBZQMEAxMDggohA..."}\' (values are base64 SPKI DER of an ML-DSA, P-384, P-256 or Ed25519 key; an ' +
        'ML-DSA-87 key starts "MIIKMjALBglghkgBZQMEAxM", a P-384 key "MHYwEAYHKoZIzj0CAQYFK4EEACIDYgAE"), the list shape ' +
        '\'[{"keyId":"key-1","publicKey":"MIIKMjALBglghkgBZQMEAxMDggohA..."}]\', or the raw ' +
        'GET /v1/verification-keys response envelope (\'{"data":[...], ...}\'); the ' +
        '.data array is unwrapped automatically, so the agledger_api response can be ' +
        'passed straight through, and each key\'s signed statements are walked with trustAnchors). ' +
        'Merged over any keys embedded in the export. Required for the org-read log, whose tree heads carry no key. ' +
        'Where a key came from is not whether it is ' +
        'trusted: the Server serves these along with the export. That is trustAnchors.',
    ),
  trustAnchors: z
    .array(z.string())
    .optional()
    .describe(
      'Recommended. SPKI digests ("sha256:<64 hex>") of vault keys you took out of band: the installer ' +
        'prints the first vault key\'s, and the Server\'s signing-key-digest.js derives one from a key ' +
        'the operator holds. Ask the operator for it; do not take it from the export ' +
        '(exportMetadata.anchoredFrom) or from GET /v1/verification-keys, which are the Server\'s own word. ' +
        'The signed key statements the export carries are walked from these: an entry signed by a key ' +
        'the walk does not reach fails CHAIN_SIGNING_KEY_UNANCHORED, and a statement that does not hold ' +
        'fails at position 0 with KEY_STATEMENT_INVALID, KEY_CLOSURE_INVALID or CHAIN_KEY_WINDOW_DRIFT. ' +
        'Without it, result.keyTrust.status is "no_anchor": valid:true then means only that the chain ' +
        'is intact against keys nobody pinned, not that it is trusted.',
    ),
  distrustedKeys: z
    .array(z.string())
    .optional()
    .describe(
      'Optional. The operator\'s VAULT_DISTRUSTED_KEYS entries: "sha256:<64 hex>", optionally ' +
        '"@<RFC 3339 instant>". What such a key signed from that instant (with none, from its retirement) ' +
        'counts for nothing in the walk. Requires trustAnchors. A dated entry may name a key also in ' +
        'trustAnchors, which then vouches for what that key signed before the instant; an undated one may not. ' +
        'Where an export lists a key retired at the instant the Server distrusts it from (distrustedFrom), earlier ' +
        'than its signed retirement, a run without the same entry fails on that window, and the finding names the ' +
        'distrustedKeys entry to confirm with the operator.',
    ),
  agentKeys: jsonStringField
    .optional()
    .describe(
      'Optional public keys of agent certs, JSON-encoded: an array of JWKs ' +
        '({"kty":"AKP","alg":"ML-DSA-87","pub":"..."}, {"kty":"EC","crv":"P-384","x":"...","y":"..."}, or for a cert issued before Server 4.0.0 {"kty":"OKP","crv":"Ed25519","x":"..."}), one JWK, or a {"keys":[...]} JWK Set (the file AGLEDGER_AGENT_KEYS_FILE collects), ' +
        'where an entry may wrap its key as {"publicKeyJwk":{...}}. Each is the publicKeyJwk an agent sent at cert exchange (also the cnf.jwk ' +
        'claim in its certJws; agledger_discover shows this server\'s own as agentKey). ' +
        'An entry whose sealed agent signature names one of these keys by thumbprint has that ' +
        'signature re-verified offline, and fails CHAIN_AGENT_SIGNATURE_INVALID if it does not verify. ' +
        'Without it, agent signatures are counted in result.agentSignatures but not checked.',
    ),
  federationKeys: jsonStringField
    .optional()
    .describe(
      'Optional peer federation keys, as a JSON-encoded object \'{"<hubId>":"<key>"}\' or array ' +
        '\'[{"hubId":"...","publicKey":"..."}]\', each key the peer Server\'s federation key as its ' +
        'operator gives it (ML-DSA-87 or ES384 as base64 SPKI DER; for a Server before 4.0.0 its Ed25519 key as base64 SPKI DER or base64 of the raw 32 bytes). ' +
        'A receiving Server seals each peer message it accepts on the chain entry it writes (payload.wire), ' +
        'as the peer signed it. Every sealed message is held to its body hash and to its entry; one from a ' +
        'hub given here also has its signature re-verified under that key, which checks what the peer ' +
        'asserted from this export alone, and fails CHAIN_FEDERATION_WIRE_INVALID if it does not verify. ' +
        'After a peer changes its federation key, add "history" to an array entry: the JSON the peer serves at ' +
        'GET /.well-known/agledger-federation-keys.json (no auth). Every key it links to that entry\'s publicKey ' +
        'through successions both keys signed is then trusted inside its window, so entries sealed before the ' +
        'change verify; each message is placed in its key\'s window by its signed wire.timestamp. A hub may appear ' +
        'twice, to pin a key no succession links or one the history does not list. ' +
        'Federation key histories need a Server 2.2 or later on the peer. ' +
        'A message signed more than 300 seconds after its key\'s retirement fails CHAIN_FEDERATION_WIRE_INVALID unless ' +
        'allowAfterRetirement is true. result.federationWire counts present, verified, failed and afterRetirement ' +
        '(accepted under allowAfterRetirement, signed by the peer under a key it had already retired).',
    ),
  allowAfterRetirement: z
    .boolean()
    .optional()
    .describe(
      'Accept a sealed peer message signed under a key after that key\'s retirement, and count it in ' +
        'result.federationWire.afterRetirement, for a peer that kept signing briefly after rotating because its process ' +
        'had not restarted. Without it such a message fails CHAIN_FEDERATION_WIRE_INVALID.',
    ),
  expectedEntryCount: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      'The number of entries the export must hold, taken out of band (the record\'s entry count from the Server or an ' +
        'earlier export). The counts an export states about itself are unsigned, so an export cut from the end with them ' +
        'deleted verifies; with this set it fails CHAIN_POSITION_GAP, and result.optionalChecks.entry_count is "applied".',
    ),
  requireKeyId: z
    .string()
    .optional()
    .describe(
      'If set, every entry must reference this keyId. Rejects exports signed by a ' +
      'retired or unexpected key even if cryptographically valid.',
    ),
  requireSuppliedKeys: z
    .boolean()
    .optional()
    .describe(
      'Refuse keys embedded in the export: an entry whose only key is export-embedded fails ' +
      'CHAIN_KEY_POLICY_VIOLATION, so every signature is checked against a key from publicKeys.',
    ),
  anchorDocuments: jsonStringField
    .optional()
    .describe(
      'Optional: anchor documents from the Server\'s anchor bucket (the objects under ' +
        'vault-anchors/), JSON-encoded as an array whose items are each the document as stored, or ' +
        '{"source":"<bucket path>","document":{...}} (the bucket key is read from source when it is the object\'s path; ' +
        'or give "objectKey"). Each document whose checkpoint verifies under the export\'s keys, signed at or before the ' +
        'export\'s read time (anchorsJudgedThroughIat, or exportDate), is compared with the chain: one above the last entry held and signed before it fails ANCHOR_CHAIN_CUT, ' +
        'one whose tip is not the entry at its position ANCHOR_CHAIN_REWRITTEN, two at one position over different tips ' +
        'ANCHOR_FORK, unless a verified acknowledgement of lost history the export carries accounts for it ' +
        '(result.acknowledgedRewinds, or acknowledgements). Every other document is listed as not comparable with its reason. result.anchors ' +
        'gives each verdict and the counts. The export\'s own read time is unsigned: an anchor above the last entry held that is set aside on it, ' +
        'or with no read time, holds the verdict at "unanchored" (result.capped) until exportDate is given. On a walk each document is compared ' +
        'with the chain it signs, judged through exportDate less one second, else the latest page read time less one second ' +
        '(a schema-chain walk through its checkpoint block when it applies one); where more than one failure applies to a chain, an acknowledgement ' +
        'that does not verify is named first, then a fork, then a cut or a rewrite; an anchor outside the run of a ' +
        'chain held in part reads chain_held_in_part; a document of a chain the walk holds no entry of is held to the walk\'s query ' +
        '(inside it, signed before the read and verifying under a trusted key, it fails ANCHOR_CHAIN_CUT); and acknowledgements come from the ' +
        'platform-ops chain when the walk holds it whole, from the exportMetadata.acknowledgedRewinds each page of a Server 4.0.0 walk carries, and from acknowledgements. ' +
        'result.anchors.verdicts carry each chainKey.',
    ),
  checkpoints: jsonStringField
    .optional()
    .describe(
      'Optional, for a walk: a page of GET /v1/audit-vault/checkpoints as the Server returned it, or a JSON array of its ' +
        'pages, JSON-encoded. Each signed checkpoint filed under a chain the walk holds is verified (claim, key, signature, ' +
        'key window) and held to the entry at its position: a different payloadHash fails CHECKPOINT_HASH_MISMATCH, and one ' +
        'signed before the walk\'s read time above the last entry of a chain the walk holds to its tip fails CHECKPOINT_ROW_MISSING. ' +
        'A listed checkpoint of a chain the walk holds no entry of, inside the walk\'s query and verifying under a trusted key, fails CHECKPOINT_ROW_MISSING too (result.chainSet). ' +
        'A walk verifies each chain through the last position it holds; result.chains[].heldTo says whether the page ' +
        'content or a signed checkpoint holds it there. Refused on an audit export, which embeds its chain\'s latest.',
    ),
  complianceRecords: jsonStringField
    .optional()
    .describe(
      'Optional, for a record\'s audit export: compliance records as GET /v1/records/{id}/compliance-records/{complianceRecordId} ' +
        'returns one, an array of them, or the GET /v1/records/{id}/compliance-records list response, JSON-encoded. Each ' +
        'body is held to the COMPLIANCE_ATTESTATION entry that names it: its attestation must hash (SHA-256 over RFC 8785) ' +
        'to the signed contentHash (CONTENT_HASH_MISMATCH) and its fields must be the signed ones (CONTENT_FIELD_DRIFT); ' +
        'one of this record that no entry names fails CONTENT_ROW_UNSIGNED. result.attestations lists each content-bound entry.',
    ),
  proof: jsonStringField
    .optional()
    .describe(
      'Optional, for an org-read tree head given as export: the inclusion proof for one leaf, the response body of ' +
        'GET /v1/audit/org-reads/checkpoints/{id}/proof with params {"leaf":<leafIndex>}, JSON-encoded. It is held to the tree head ' +
        '(index, tree size, root) and its audit path walked from the leaf to the signed root; a failure is TENANT_READ_PROOF_INVALID. ' +
        'A 409 with retryable false from that route says the log does not reproduce the signed root, or the leaf\'s stored bytes do not hash to its leaf hash: report it, do not retry.',
    ),
  leaf: jsonStringField
    .optional()
    .describe(
      'Optional, with proof: the leaf the proof is walked from, JSON-encoded. A row of GET /v1/audit/org-reads (or a page ' +
        'holding the row at the proof\'s index): its leaf hash is placed in the tree, and its other columns are bound to ' +
        'nothing signed, since the listing serves no envelope (result.leaf.fieldsBound false). Or a dump\'s org_admin_reads ' +
        'row: its leaf hash is recomputed from its envelope bytes (TENANT_READ_LEAF_HASH_MISMATCH) and its columns are held ' +
        'to its signed claim. Without it the proof\'s own leafHash is walked.',
    ),
  cosignerKeys: jsonStringField
    .optional()
    .describe(
      'Optional, for the org-read log: witness public keys, JSON-encoded as \'{"<witnessKeyId>":"<base64 SPKI>"}\' or ' +
        '\'[{"keyId":"...","publicKey":"..."}]\' (Ed25519, ECDSA P-256 or P-384, or ML-DSA). A tree head\'s witness ' +
        'co-signature is verified over its envelope bytes (the decoded coseSign1Base64) under the key for its witnessKeyId, ' +
        'read as hex or base64; one that does not verify fails TENANT_CHECKPOINT_COSIGNATURE_INVALID.',
    ),
  requireCosignature: z
    .boolean()
    .optional()
    .describe('Optional, for the org-read log: a tree head without a co-signature verified under cosignerKeys fails TENANT_CHECKPOINT_COSIGNATURE_INVALID.'),
  exportDate: z
    .string()
    .optional()
    .describe(
      'Optional: when you read the audit export, or the last page of a walk (RFC 3339, e.g. "2026-12-04T09:30:00Z"). ' +
        'Anchors and listed checkpoints signed after it are listed and not judged; one signed before it above a chain\'s ' +
        'last entry held fails. It takes precedence over the read time the artifact states about itself (exportMetadata.exportDate, ' +
        'checkpointEvidence.anchorsJudgedThroughIat), which nothing signs: without it, an anchor above the last entry held that ' +
        'is set aside on the artifact\'s own time holds the verdict at "unanchored" (result.capped). A time earlier than the signed ' +
        'iat of an entry the artifact holds is refused, naming the entry. On a walk, a page that states its own read time ' +
        '(exportMetadata.exportDate) dates its batched entries by it, and this dates the pages that state none (a Server before 4.0.0 ' +
        'serves those): a batched entry with no inclusion proof there, written within 300 seconds before it, reads as waiting for its ' +
        'batch head; with no read time each such entry fails BATCH_UNATTESTED. result.readTime.source says which dated the walk.',
    ),
  acknowledgements: jsonStringField
    .optional()
    .describe(
      'Optional, for an audit export or a walk: acknowledgements of lost history the artifact does not carry, JSON-encoded as an ' +
        'array whose items are each a record\'s audit export (its checkpointEvidence.acknowledgedRewinds, for a record the rewind covers), ' +
        'a page of a bulk export walk under a platform key (its platform-ops chain holds the RESTORE_EPOCH entries), or an array of ' +
        'acknowledgedRewinds items. Each is verified from its own envelope (result.suppliedAcknowledgements) and only its signed ' +
        'coveredFindings are read. An org admin\'s walk of a Server before 4.0.0 holds no platform-ops chain, so a rewind it shows reads ' +
        'as ANCHOR_CHAIN_CUT until one is given; a page of a 4.0.0 walk carries them and they are read automatically. ' +
        'A GET /v1/admin/vault/rewind response carries no signed entry and is refused.',
    ),
} satisfies z.ZodRawShape;

/** The `anchorDocuments` argument decoded, or the error result that refuses it. */
function decodedAnchorDocuments(raw: string | undefined): AnchorDocumentInput[] | ReturnType<typeof errorResult> | undefined {
  if (raw === undefined || raw === '') return undefined;
  const decoded = parseJsonObject(raw, 'anchorDocuments', { allowArray: true });
  if (!decoded.ok) return decoded.error;
  const list = anchorDocumentList(decoded.value);
  if (typeof list === 'string') {
    return errorResult(list, 'INVALID_ARGUMENT', 'Pass anchorDocuments as a JSON array of anchor documents as the bucket stores them, or of {"source":"<bucket path>","document":{...}}.');
  }
  return list;
}

export class AgledgerMcpServer {
  readonly mcp: McpServer;
  readonly client: ApiClient;
  /** The cert credential, when the server authenticates with an OIDC token source. */
  private readonly oidcCredential: OidcCertCredential | undefined;
  private readonly agentKeysFile: string | undefined;

  constructor(options: AgledgerMcpServerOptions) {
    // No placeholder default. agledger.example.com resolves nowhere, so a
    // missing --api-url surfaced as a DNS failure against a host the operator
    // never configured, on every tool call. Every deployment is self-hosted, so
    // there is no default worth having. Fail at startup, where it can be read.
    const apiUrl = options.apiUrl;
    if (!apiUrl) {
      throw new Error(
        'No API URL configured. AGLedger is self-hosted, so the MCP server cannot guess your Server: ' +
          'pass --api-url <url> or set AGLEDGER_API_URL.',
      );
    }

    this.oidcCredential = !options.apiKey && options.oidc ? new OidcCertCredential(options.oidc) : undefined;
    this.agentKeysFile = options.oidc?.agentKeysFile;
    const credential = options.apiKey ? options.apiKey : this.oidcCredential;
    if (Boolean(options.apiKey) === Boolean(options.oidc) || !credential) {
      throw new Error(
        'Configure exactly one credential: an API key (--api-key or AGLEDGER_API_KEY) or an OIDC token source ' +
          '(AGLEDGER_OIDC_TOKEN_CMD or AGLEDGER_OIDC_TOKEN_FILE).',
      );
    }

    this.client = new ApiClient(
      apiUrl,
      credential,
      options.timeoutMs,
      options.onBehalfOf ? new DelegationSource(options.onBehalfOf) : undefined,
    );

    this.mcp = new McpServer(
      { name: 'agledger-mcp-server', version: SERVER_VERSION },
      { capabilities: { tools: {}, resources: {} } },
    );

    this.registerTools();
    this.registerResources();
  }

  private registerTools(): void {
    const client = this.client;

    this.mcp.registerTool(
      'agledger_discover',
      {
        title: 'Discover AGLedger API',
        description:
          'Returns API health, your identity, available scopes, and a quickstart workflow. ' +
          'Call this first. The response tells you who you are and what to do next.',
        inputSchema: toolInput(DISCOVER_ARGS),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
        // SEP-1880 tool-level scopes (early adoption). This tool calls /health
        // (public), /v1/scope-profiles (public, security:[]), and /v1/auth/me
        // (authenticated but no scope gate by design, since any valid key may
        // introspect its own context). No NAMED scope is required, so the list
        // is empty: a valid API key suffices, but no specific scope gates it.
        _meta: { requiredScopes: [] as string[] },
      },
      async (args) => {
        const refused = unknownArgumentResult('agledger_discover', DISCOVER_ARGS, args);
        if (refused) return refused;
        try {
          const [health, identity, scopeProfiles] = await Promise.allSettled([
            // Anonymous, so "is the Server up" stays answerable when the
            // credential is what is broken.
            client.request('GET', '/health', { anonymous: true }),
            client.request('GET', '/v1/auth/me'),
            client.request('GET', '/v1/scope-profiles'),
          ]);

          const result: Record<string, unknown> = {};

          // One section per call. A call the API refused is marked with the
          // HTTP status and the API's own body, so a failed section never reads
          // as an answer, and one that never completed carries the error.
          const section = (call: PromiseSettledResult<ApiResponse>): unknown => {
            if (call.status === 'rejected') return { error: describeError(call.reason) };
            if (call.value.ok) return call.value.body;
            const body = call.value.body !== null && typeof call.value.body === 'object' ? call.value.body : {};
            return { httpStatus: call.value.status, ...body, error: true };
          };

          result.health = section(health);
          if (identity.status === 'rejected') {
            const credentialError = credentialErrorResult(identity.reason);
            result.identity = credentialError ? credentialError.structuredContent : section(identity);
          } else {
            result.identity = section(identity);
          }
          result.scopeProfiles = section(scopeProfiles);

          // The cert key this server signs request bodies with. The cert
          // carries only its thumbprint, so this is the key agledger_verify's
          // agentKeys needs to re-verify what this server signed.
          if (this.oidcCredential) {
            result.agentKey = {
              publicKeyJwk: this.oidcCredential.publicKeyJwk,
              ...(this.agentKeysFile ? { recordedIn: this.agentKeysFile } : {}),
              note: 'Pass this key in agledger_verify agentKeys to re-verify the agent signatures this server sealed. One key per server process.',
            };
          }

          // Whether writes carry an AGLedger-On-Behalf-Of delegation, and from
          // where. The token itself is never shown.
          const delegationOrigin = client.delegationOrigin;
          result.delegation = delegationOrigin
            ? {
                configured: true,
                source: delegationOrigin,
                note: 'Each record, dispute and compliance write carries an AGLedger-On-Behalf-Of delegation token; the Server seals it as predicate.on_behalf_of on the chain entry.',
              }
            : { configured: false };

          result.quickstart = QUICKSTART;
          result.docs = DOCS;

          return { content: mirrorContent(result), structuredContent: result };
        } catch (err) {
          return errorResult(describeError(err), 'DISCOVER_FAILED');
        }
      },
    );

    this.mcp.registerTool(
      'agledger_api',
      {
        title: 'AGLedger API',
        description:
          'Make any AGLedger API call. API routes live under /v1/; the discovery documents ' +
          '(/openapi.json, /llms.txt, /llms-full.txt, /lifecycle) and /a2a sit at the root. ' +
          'Most responses carry nextSteps: follow them when present (listing pages, GET /v1/schemas ' +
          'and GET /v1/admin/orgs carry none). Workflow: ' +
          '1. GET /v1/schemas, list Record types. ' +
          '2. GET /v1/schemas/{type}, get required fields and examples. ' +
          '3. POST /v1/records, create a record. ' +
          '4. POST /v1/records/{id}/completions, submit evidence when done. ' +
          'Approval before an action (a permit, a record of a type whose lifecycle is "permit"): ' +
          'POST /v1/records with requestedBy {"subject": the party that asked} and the action as criteria returns status PENDING_APPROVAL and an actionDigest; ' +
          'an approver that is neither the creator nor that party reads its queue at GET /v1/records/search?awaitingActor=approver and decides with ' +
          'POST /v1/records/{id}/approve {"note"} or /deny {"reason"} (/revoke ends a pending or approved permit early); ' +
          'the creator then calls POST /v1/records/{id}/redeem {"actionDigest", "requestId": one id per use} just before running the action, ' +
          'and the same requestId again returns the same answer with replayed true. ' +
          'GET /v1/records/{id}/permit-evidence returns the action, who asked, who decided, every use and named checks over the signed chain (scope audit:read: an admin key, or an agent key granted it). ' +
          'Keeping ongoing work answerable: the ledger is append-only, so every past state ' +
          'keeps matching a filter forever. When a record replaces an earlier one, send ' +
          'supersedesRecordId on the new record; then GET /v1/records/search?superseded=false ' +
          'returns only what is current. Read supersededByCount on a record to tell whether it ' +
          'is still current (0) or has been replaced; above 1 means two writers superseded it ' +
          'independently, so there are that many current heads and no single answer. ' +
          'Filter on signed fields with criteria[key]=value, which selects on the same bytes an ' +
          'auditor verifies offline; metadata[key]=value filters an unsigned annotation instead. ' +
          'If a call fails, the error says how to recover: recoveryHint on an error from the Server, ' +
          'suggestion on an error this tool raises itself (a bad argument, a timeout, a credential failure). ' +
          'Say what produced the work: POST /v1/records and POST /v1/records/{id}/completions take an optional ' +
          'producedBy object (modelProvider, modelId, modelVersion, agentSoftware, agentSoftwareVersion, promptDigest, ' +
          'configDigest; digests are sha256:, sha384: or sha512: hex). Search takes traceId, originRecordId, ' +
          'producedBy[key]=value and numeric bounds written as criteriaGte[amount]=500 (also criteriaGt/Lt/Lte and the ' +
          'metadata twins); pass them in params as nested objects, e.g. {"criteriaGte":{"amount":500}}. ' +
          'GET /v1/records/counts takes the same filters plus groupBy, up to two comma-joined dimensions ' +
          '(type, status, performerAgentId, principalAgentId, category, gateMode, operatingMode, createdDay, createdMonth). ' +
          'A verdict (POST /v1/records/{id}/verdict) may add signatureMeaning (authorship, review, approval or responsibility): ' +
          'it is taken only on an ephemeral OIDC cert, and the Server refuses it with 422 on an API key. ' +
          'GET /v1/records/{id}/audit-export takes format=html and returns the page as text exactly as the Server sent it; ' +
          'use the default JSON export for agledger_verify. ' +
          'On a keyed write, 409 IDEMPOTENCY_KEY_IN_FLIGHT means the first attempt is still running: retry with the same key ' +
          'after Retry-After (an error result carries it as retryAfter, in seconds, beside httpStatus). 409 IDEMPOTENT_WRITE_COMMITTED means it already landed: follow its refreshUrl, do not retry. ' +
          '503 SERVER_SHUTTING_DOWN is retryable. ' +
          'For the full API catalog, GET /openapi.json (or read the agledger://openapi resource); ' +
          'for prose orientation, GET /llms.txt (or read the agledger://llms.txt resource). ' +
          'For GET/DELETE, params become query parameters. For POST/PUT/PATCH, params become the JSON body. ' +
          'When agledger_discover reports a delegation, each record, dispute and compliance write carries the ' +
          'AGLedger-On-Behalf-Of header the operator configured; it is not something you pass.',
        inputSchema: toolInput(API_ARGS),
        annotations: {
          readOnlyHint: false,
          // This tool dispatches to any route, including DELETE/PATCH, so it can
          // perform destructive, non-idempotent operations, so it is marked
          // destructive and not idempotent.
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
        // SEP-1880 _meta.requiredScopes is deliberately OMITTED for this tool.
        // agledger_api is the universal dispatcher; it forwards arbitrary
        // method+path to every route, each with its own scope requirement
        // (records:read, records:write, etc.). The required scope is route-
        // dependent and enforced server-side per request; it cannot be
        // statically declared for the dispatcher as a whole, so no scope is
        // listed here. A caller sees the missing scopes in the API's 403
        // response (missingScopes), forwarded verbatim.
      },
      async (args) => {
        const refused = unknownArgumentResult(
          'agledger_api',
          API_ARGS,
          args,
          'The request body (POST/PUT/PATCH) and the query string (GET/DELETE) both go in `params`.',
        );
        if (refused) return refused;
        let sentKey: string | undefined;
        try {
          const { method, path, params, idempotencyKey } = args;

          if (!path.startsWith('/')) {
            return errorResult(
              'Path must start with /. All API routes use /v1/ prefix. ' +
                'Example: /v1/records, /v1/schemas. Call agledger_discover for the full workflow.',
              'PATH_INVALID',
              'Prefix the path with /v1/ (e.g. /v1/records). Call agledger_discover if unsure which path to use.',
            );
          }

          // Reject protocol-relative paths. `//evil.com/x` passes the
          // startsWith('/') check but `new URL(path, apiUrl)` resolves it to a
          // DIFFERENT origin (https://evil.com/x), which would send the
          // `Authorization: Bearer <apiKey>` header off-origin (key exfiltration).
          // A legitimate API path is a single-slash absolute path on this origin.
          if (path.startsWith('//')) {
            return errorResult(
              'Path must not start with //',
              'PATH_INVALID',
              'Use a single-slash absolute path on this API (e.g. /v1/records). A // prefix resolves to a different host.',
            );
          }

          // Reject control characters before building the request URL. Tool input
          // is untrusted; control chars enable request-line / header injection and
          // never appear in a legitimate API path.
          if (Array.from(path).some((ch) => ch.charCodeAt(0) <= 0x1f || ch.charCodeAt(0) === 0x7f)) {
            return errorResult(
              'Path contains control characters.',
              'PATH_INVALID',
              'Remove control characters (newlines, tabs, null bytes) from the path.',
            );
          }

          const options: {
            query?: Record<string, unknown>;
            body?: unknown;
            idempotencyKey?: string;
          } = {};

          // The key is fixed here, not left for the client to generate, so a
          // timeout error can name the key that went out. Only POST carries one.
          sentKey = method === 'POST' ? (idempotencyKey ?? crypto.randomUUID()) : undefined;
          if (sentKey !== undefined) options.idempotencyKey = sentKey;

          if (params !== undefined && params !== '') {
            const decoded = parseJsonObject(params, 'params');
            if (!decoded.ok) return decoded.error;
            if (method === 'GET' || method === 'DELETE') {
              options.query = decoded.value;
            } else {
              options.body = decoded.value;
            }
          }

          const response = await client.request(method, path, options);

          if (response.ok) {
            const body = response.body as Record<string, unknown>;
            // A text response (format=html|csv|ndjson on an audit export) is
            // handed back as the Server sent it, not as an escaped JSON string.
            // structuredContent keeps the {_raw, _contentType} wrapper.
            const text =
              typeof body?._raw === 'string' ? [{ type: 'text' as const, text: body._raw }] : mirrorContent(body);
            return {
              content: text,
              structuredContent: body,
            };
          }

          // Forward the API error body verbatim. The API owns error guidance;
          // the MCP does not enrich, translate, or inject suggestions. What it
          // adds is what the body cannot say: the HTTP status, and the seconds
          // of a Retry-After header, which the tool description tells the model
          // to honour. The body's own fields win over both.
          const errorBody = {
            httpStatus: response.status,
            ...(response.retryAfterSeconds !== undefined ? { retryAfter: response.retryAfterSeconds } : {}),
            ...((response.body ?? {}) as Record<string, unknown>),
          };

          return {
            content: mirrorContent(errorBody),
            structuredContent: errorBody,
            isError: true,
          };
        } catch (err) {
          const credentialError = credentialErrorResult(err);
          if (credentialError) return credentialError;
          if (err instanceof DOMException && err.name === 'AbortError') {
            return errorResult(
              'The API did not respond in time. The request may still have been applied.',
              'TIMEOUT',
              sentKey
                ? `Retry the same request with idempotencyKey "${sentKey}": the Server returns the original result if the first attempt was applied, and applies it once if not. A new key can create a duplicate. If your instance is slow to respond, start agledger-mcp with --timeout <seconds> (or AGLEDGER_TIMEOUT).`
                : 'Retry the same request. This method carries no idempotency key. If your instance is slow to respond, start agledger-mcp with --timeout <seconds> (or AGLEDGER_TIMEOUT).',
              sentKey ? { idempotencyKey: sentKey } : undefined,
            );
          }
          if (err instanceof TypeError && err.message.includes('fetch')) {
            return networkErrorResult(err, sentKey);
          }
          if (err instanceof QueryShapeError) {
            return errorResult(err.message, 'INVALID_ARGUMENT', 'Give each params entry a string, number or boolean, or an object of them one level deep (params: { criteriaGte: { amount: 500 } }). Nothing was sent.');
          }
          return errorResult(describeError(err), 'UNKNOWN_ERROR');
        }
      },
    );

    this.mcp.registerTool(
      'agledger_verify',
      {
        title: 'Verify Audit Export',
        description:
          'Verify an AGLedger record audit export, or a walk of the bulk or schema-chain export, offline (format 2.0, COSE_Sign1). ' +
          'Decodes each entry\'s tagged COSE_Sign1 envelope (RFC 9052), recomputes ' +
          'sha256 over the envelope bytes, walks the hash chain, cross-checks the protected-' +
          'header chain claim against the entry fields the export lists beside the signed bytes, and verifies every envelope signature (ML-DSA, ES384, ES256 or Ed25519, dispatched from the trusted key material; anything else fails closed). ' +
          'No network calls. Pass trustAnchors (the sha256:<hex> digest of a vault key the operator ' +
          'took out of band) so the export\'s signed key statements are walked from a key you trust: ' +
          'without it the keys are taken on the export\'s word and keyTrust.status is "no_anchor". ' +
          'result.verdict is "trusted" (PASS: valid, and keyTrust.status "walked"), "failed", or "unanchored" ' +
          '(VERIFIED, NOT ANCHORED: valid, but keyTrust.status "no_anchor", or "no_anchored_signature" when the ' +
          'anchors were walked and no signature verified under a key they anchor; also NOT ANCHORED with valid false when the ' +
          'trustAnchors reach none of the export\'s keys and it verifies without them, as for another Server\'s pin, and ' +
          'when they are a key from before the Server moved to ML-DSA and it verifies with the ML-DSA key that key handed over ' +
          'to pinned as well: keyTrust.successorPins names it, to confirm with the operator before pinning); ' +
          'an unanchored result is not a trusted verdict; "unverifiable" (COULD NOT VERIFY: valid false, this host refused signature ' +
          'checks under an algorithm the verifier supports, such as Ed25519 on a host whose OpenSSL FIPS provider is active, as the ' +
          'verifier\'s own test of the host establishes, and the export would be valid if the checks this host refused had verified: ' +
          'the signatures this host refused were not verified, so this is not a verified result; result.uncomputable names the algorithms, in consequences the other findings, and in assumed what was ' +
          'taken as verified: "data" when a trustAnchor this host computes was given (a key is then trusted only through signatures ' +
          'this host computed, out of a key already trusted, so a forged succession admits nothing and reads "failed"), "data-and-key-statements" when none was ' +
          '(the result then reads the same for a forgery: pin the Server\'s current key of an algorithm this host computes, or re-run ' +
          'where the algorithm is available); never report it as verified; a check under a ' +
          'key of a type the verifier cannot compute, which the export alone asserts, is "failed"). isError is set for "failed" and for a call that reached no verdict (a refused argument or export, an empty walk), never for "unanchored" or "unverifiable". ' +
          'result.summary states the verdict in words and the next step. result.capped lists each reason a result that would be "trusted" is "unanchored" (walk_not_read_to_end, chain_set_undecided, read_time_not_given), each with its sentence. ' +
          'On failure, brokenAt pinpoints the first failure that is not a check this host could not compute, and its canonical code ' +
          `(${EXPORT_FAILURE_CODES.join(', ')}); CHAIN_UNSUPPORTED_ALGORITHM means this host or build ` +
          'could not compute the key\'s algorithm: never read it as a pass, nor as tampering. Obtain the export via agledger_api with method=GET, path=/v1/records/{id}/audit-export. ' +
          'For a permit\'s export, result.permit carries its evidence read off the verified entries: actionDigest, requestedBy, request, decision, ' +
          'redemptions, revocation, expiry, and checks under the names GET /v1/records/{id}/permit-evidence uses, with notChecked naming what only the Server can compare. ' +
          'A permit\'s export is judged as a permit: a failed check makes verdict "failed", valid false and sets isError, on a chain that verifies too ' +
          '(permit.overall "inconsistent", permit.failedChecks names them); an unmet pin stays "unanchored" with permit.overall "unproven". ' +
          'permit.status is set only when the export\'s end is held (pass expectedEntryCount, the entry count the Server reports for the record, and the export meets it; a checkpoint is a floor, not the end) ' +
          'or an entry ended the permit (a denial, a revocation, an expiry or its last redemption); otherwise it is null, permit.lastEntryStatus is the last status the export holds, and a later entry such as a revocation is not ruled out. ' +
          'Both are null on a chain that does not verify. ' +
          'Add params \'{"evidence":true}\' to inline each completion\'s evidence and each dispute\'s filed payload: every inlined body is ' +
          're-bound to the hash its entry signs (result.evidenceBinding; an edited one fails CHAIN_EVIDENCE_BINDING_MISMATCH). ' +
          'Pass the export exactly as fetched: its length is held to the counts it states (result.entryCount), so an export with ' +
          'entries removed from the end fails CHECKPOINT_ROW_MISSING or CHAIN_POSITION_GAP. The signed checkpoint the export embeds ' +
          'is verified too (result.checkpointEvidence). Add params \'{"receipts":true}\' to have each entry carry a SCITT Receipt, verified ' +
          'under its key (result.receipts; one that does not prove its entry fails RECEIPT_INVALID). ' +
          'Hold the export to the Server\'s anchor bucket with anchorDocuments (result.anchors; ANCHOR_CHAIN_CUT, ANCHOR_CHAIN_REWRITTEN, ' +
          'ANCHOR_FORK) and give exportDate, the time you read it: the export\'s own read time is unsigned, so an anchor above the last entry held reads "unanchored" until you do (a read time earlier than a signed time the export holds is EXPORT_READ_TIME_INVALID). Rewinds the operator acknowledged are accounted for by acknowledgements. A compliance record\'s body to the contentHash its entry signs with complianceRecords (result.attestations). ' +
          'Its checkpoint coverage fields and acknowledgements of lost history are verified too (result.checkpointCoverage, ' +
          'result.acknowledgedRewinds). ' +
          'WALKS: pass as export the array of the pages of a walk of GET /v1/audit-vault/export (the bulk export, admin or platform ' +
          'key; follow each page\'s nextCursor until it is null, and on a heldBack page wait its retryAfterSeconds, 1 to 300, and resend its ' +
          'nextCursor; its heldBy names the database session holding it back) or of GET /v1/audit-vault/schema-chain/export, in any order. ' +
          'The call is one message of at most ' + DEFAULT_MAX_MESSAGE_MIB + ' MiB (a larger one closes this server; --max-message-mib or ' + MAX_MESSAGE_ENV + ' raises it), so verify a walk too large for that with agledger-verify or agledger verify on its page files. ' +
          'A walk that does not end at a null nextCursor, or shows a page missing (result.walk.endsAtNullCursor, result.walk.incomplete), reads "unanchored" at best whatever its chains read; ' +
          'result.chainSet says whether a listing or anchor documents held the set of chains. Each chain is verified as a record export of its entries ' +
          'would be; result.chains gives each chain\'s extent ("whole", or "slice" when the walk holds it only in part: a from or ' +
          'to filter, or a walk that stops early, which reads "unanchored" at best), result.walk whether the walk ends at a null nextCursor and ' +
          'why not, and result.findings the findings on the pages (EXPORT_PAGE_CONFLICT). Each list holds at most ' + RESULT_LIST_LIMIT + ' items, the worst chains first; ' +
          'result.listsShortened names each list that was cut, with its total. The verdict and the counts cover the whole walk. A batched entry served without its ' +
          'proof is judged against its own page\'s read time (exportMetadata.exportDate): waiting for its batch head within ' +
          '300 seconds, BATCH_UNATTESTED after. A walk with no entries reaches no verdict (EMPTY_WALK). result.query ' +
          '(bulk) says which filter the pages establish; when none is established every chain is a slice. Each chain is verified ' +
          'through the last position the walk holds, and result.chains[].heldTo says what holds it there: pass checkpoints, the ' +
          'pages of GET /v1/audit-vault/checkpoints, to hold it to a signed checkpoint, and anchorDocuments to compare the chains ' +
          'with the anchor bucket, judged through exportDate, else the latest page read time. ' +
          'READ LOG: every read an org admin makes of another party\'s record is a leaf of a per-org Merkle tree under signed ' +
          'tree heads. Pass as export one tree head (agledger_api GET /v1/audit/org-reads/checkpoints, one item of data) with ' +
          'publicKeys (GET /v1/verification-keys) and trustAnchors: its signed claim is held to its fields ' +
          '(TENANT_CHECKPOINT_CLAIM_MISMATCH) and its signature to an anchored key in its window. Add proof and leaf to check ' +
          'that a read is in it (TENANT_READ_PROOF_INVALID), or pass as export an array of pages of GET /v1/audit/org-reads ' +
          'and of its checkpoints to recompute every signed root the leaves reach (TENANT_CHECKPOINT_ROOT_MISMATCH; ' +
          'result.heldTo names the tree head that holds them). cosignerKeys verifies a witness co-signature. result.kind ' +
          'is org-read-checkpoint, org-read-proof or org-read-log; the verdicts are the ones above. ' +
          'For the raw COSE_Sign1 stream, use path=/v1/records/{id}/attestation.',
        inputSchema: toolInput(VERIFY_ARGS),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        // SEP-1880 tool-level scopes (early adoption). This tool verifies an
        // audit export entirely offline (no network, no API key), so no scope is
        // required to invoke it.
        _meta: { requiredScopes: [] as string[] },
      },
      async (args) => {
        const refused = unknownArgumentResult('agledger_verify', VERIFY_ARGS, args);
        if (refused) return refused;
        try {
          const {
            export: exportRaw,
            publicKeys: publicKeysRaw,
            agentKeys: agentKeysRaw,
            federationKeys: federationKeysRaw,
            anchorDocuments: anchorDocumentsRaw,
            checkpoints: checkpointsRaw,
            complianceRecords: complianceRecordsRaw,
            trustAnchors,
            distrustedKeys,
            requireKeyId,
            requireSuppliedKeys,
            allowAfterRetirement,
            expectedEntryCount,
            exportDate,
            acknowledgements: acknowledgementsRaw,
            proof: proofRaw,
            leaf: leafRaw,
            cosignerKeys: cosignerKeysRaw,
            requireCosignature,
          } = args;

          // One page's NDJSON text is not JSON; every other input is.
          const decodedExport: ParsedJson<Record<string, unknown> | unknown[]> = isNdjsonPage(exportRaw)
            ? { ok: true, value: [exportRaw] }
            : parseJsonObject(exportRaw, 'export', { allowArray: true });
          if (!decodedExport.ok) return decodedExport.error;
          const readLog = readLogInput(decodedExport.value);
          const readLogArgs = [
            proofRaw !== undefined && proofRaw !== '' ? 'proof' : null,
            leafRaw !== undefined && leafRaw !== '' ? 'leaf' : null,
            cosignerKeysRaw !== undefined && cosignerKeysRaw !== '' ? 'cosignerKeys' : null,
            requireCosignature !== undefined ? 'requireCosignature' : null,
          ].filter((a): a is string => a !== null);
          if (readLog === null && readLogArgs.length > 0) {
            return errorResult(
              `${readLogArgs.join(', ')} ${readLogArgs.length === 1 ? 'applies' : 'apply'} to the org-read log, and export is not an org-read tree head nor pages of its listings.`,
              'INVALID_ARGUMENT',
              'Pass an org-read tree head (agledger_api GET /v1/audit/org-reads/checkpoints, one item of data) as export, or drop these arguments.',
            );
          }
          const walk = readLog === null ? exportWalk(decodedExport.value) : null;
          if (walk !== null && 'refused' in walk) {
            return errorResult(walk.refused, 'INVALID_EXPORT', WALK_SUGGESTION);
          }
          const exportData = decodedExport.value;
          if (readLog === null && walk === null && (Array.isArray(exportData) || !('entries' in exportData))) {
            return errorResult(
              'Input is not a valid audit export, nor the pages of a walk of GET /v1/audit-vault/export or GET /v1/audit-vault/schema-chain/export. ' +
                'Expected an object with exportMetadata and entries, or an array of export pages.',
              'INVALID_EXPORT',
              'Call agledger_api with method=GET and path=/v1/records/{id}/audit-export, then pass the response body as the `export` argument; ' +
                `or ${WALK_SUGGESTION.charAt(0).toLowerCase()}${WALK_SUGGESTION.slice(1)}`,
            );
          }

          // Parsed here as well as in verify-core so a malformed digest is
          // reported against the argument that carried it.
          try {
            parseTrustAnchors(trustAnchors ?? []);
            parseDistrustedKeys(distrustedKeys ?? []);
          } catch (err) {
            return errorResult(
              describeError(err),
              'INVALID_ARGUMENT',
              'Pass trustAnchors as ["sha256:<64 hex>"] and distrustedKeys as ["sha256:<64 hex>" or "sha256:<64 hex>@<RFC 3339 instant>"].',
            );
          }
          try {
            assertNotPinnedAndDistrusted(trustAnchors, distrustedKeys);
          } catch (err) {
            return errorResult(
              describeError(err),
              'INVALID_ARGUMENT',
              'Keep the pin and give the leaked key the instant it leaked, "sha256:<64 hex>@<RFC 3339 instant>"; or, if nothing it signed is vouched for, drop it from trustAnchors.',
            );
          }
          const anchored = trustAnchors !== undefined && trustAnchors.length > 0;
          // verify-core reads distrusted keys only during the walk, so without
          // an anchor they would be dropped without a word.
          if (!anchored && distrustedKeys !== undefined && distrustedKeys.length > 0) {
            return errorResult(
              'distrustedKeys is read only during the key-statement walk, which needs trustAnchors.',
              'INVALID_ARGUMENT',
              'Pass trustAnchors with the sha256:<hex> digest of a vault key the operator took out of band.',
            );
          }

          let publicKeys: Record<string, string> | ReadonlyArray<SuppliedKeyEntry> | undefined;
          if (publicKeysRaw !== undefined && publicKeysRaw !== '') {
            const decodedKeys = parseJsonObject(publicKeysRaw, 'publicKeys', { allowArray: true });
            if (!decodedKeys.ok) return decodedKeys.error;
            publicKeys = unwrapVerificationKeys(decodedKeys.value);
          }

          let agentKeys: Array<AgentPublicKeyJwk | AgentKeyEntry> | undefined;
          if (agentKeysRaw !== undefined && agentKeysRaw !== '') {
            const decodedAgentKeys = parseJsonObject(agentKeysRaw, 'agentKeys', { allowArray: true });
            if (!decodedAgentKeys.ok) return decodedAgentKeys.error;
            agentKeys = agentKeyList(decodedAgentKeys.value);
          }

          let federationKeys: Record<string, string> | FederationKeyEntry[] | undefined;
          if (federationKeysRaw !== undefined && federationKeysRaw !== '') {
            const decodedFederationKeys = parseJsonObject(federationKeysRaw, 'federationKeys', { allowArray: true });
            if (!decodedFederationKeys.ok) return decodedFederationKeys.error;
            federationKeys = decodedFederationKeys.value as Record<string, string> | FederationKeyEntry[];
          }

          const shared = {
            publicKeys,
            agentKeys,
            federationKeys,
            requireKeyId,
            requireSuppliedKeys,
            ...(allowAfterRetirement !== undefined ? { allowAfterRetirement } : {}),
            ...(anchored ? { trustAnchors, distrustedKeys } : {}),
          };

          if (readLog !== null) {
            const stray = [
              agentKeysRaw !== undefined && agentKeysRaw !== '' ? 'agentKeys' : null,
              federationKeysRaw !== undefined && federationKeysRaw !== '' ? 'federationKeys' : null,
              anchorDocumentsRaw !== undefined && anchorDocumentsRaw !== '' ? 'anchorDocuments' : null,
              checkpointsRaw !== undefined && checkpointsRaw !== '' ? 'checkpoints' : null,
              complianceRecordsRaw !== undefined && complianceRecordsRaw !== '' ? 'complianceRecords' : null,
              requireKeyId !== undefined ? 'requireKeyId' : null,
              requireSuppliedKeys !== undefined ? 'requireSuppliedKeys' : null,
              allowAfterRetirement !== undefined ? 'allowAfterRetirement' : null,
              expectedEntryCount !== undefined ? 'expectedEntryCount' : null,
              exportDate !== undefined ? 'exportDate' : null,
              acknowledgementsRaw !== undefined && acknowledgementsRaw !== '' ? 'acknowledgements' : null,
            ].filter((a): a is string => a !== null);
            if (stray.length > 0) {
              return errorResult(
                `${stray.join(', ')} ${stray.length === 1 ? 'does' : 'do'} not apply to the org-read log.`,
                'INVALID_ARGUMENT',
                'The org-read log takes publicKeys, trustAnchors, distrustedKeys, cosignerKeys, requireCosignature, proof and leaf.',
              );
            }
            if (readLog.kind === 'proof') {
              return errorResult(
                'export holds an org-read inclusion proof. Pass the tree head it is for as export and the proof as proof.',
                'INVALID_ARGUMENT',
                'Call agledger_verify with export set to the tree head (GET /v1/audit/org-reads/checkpoints, one item of data), proof set to the proof, and leaf set to the row of GET /v1/audit/org-reads.',
              );
            }
            if (readLog.kind === 'walk' && readLogArgs.some((a) => a === 'proof' || a === 'leaf')) {
              return errorResult('proof and leaf go with one org-read tree head as export, not with listing pages.', 'INVALID_ARGUMENT', 'Pass the tree head the proof is for as export.');
            }
            if (leafRaw !== undefined && leafRaw !== '' && (proofRaw === undefined || proofRaw === '')) {
              return errorResult('leaf names the leaf an inclusion proof is walked from: pass the proof as proof.', 'INVALID_ARGUMENT', 'Fetch it with agledger_api GET /v1/audit/org-reads/checkpoints/{id}/proof and params {"leaf":<leafIndex>}.');
            }
            const needsKeys = readLog.kind === 'checkpoint' || readLog.checkpoints.length > 0;
            if (needsKeys && publicKeys === undefined) {
              return errorResult(
                'An org-read tree head carries no key of its own, so publicKeys is required.',
                'INVALID_ARGUMENT',
                'Call agledger_api with method=GET and path=/v1/verification-keys, pass the response as publicKeys, and pin a vault key in trustAnchors.',
              );
            }
            let cosignerKeys: Record<string, unknown> | unknown[] | undefined;
            if (cosignerKeysRaw !== undefined && cosignerKeysRaw !== '') {
              const decoded = parseJsonObject(cosignerKeysRaw, 'cosignerKeys', { allowArray: true });
              if (!decoded.ok) return decoded.error;
              cosignerKeys = decoded.value;
            }
            const options: VerifyOrgReadOptions = {
              ...(publicKeys !== undefined ? { publicKeys } : {}),
              ...(anchored ? { trustAnchors, distrustedKeys } : {}),
              ...(cosignerKeys !== undefined ? { cosignerKeys: cosignerKeys as VerifyOrgReadOptions['cosignerKeys'] } : {}),
              ...(requireCosignature !== undefined ? { requireCosignature } : {}),
            };
            let kind: ReadLogKind;
            let result: ReadLogResult;
            if (readLog.kind === 'checkpoint' && proofRaw !== undefined && proofRaw !== '') {
              const decodedProof = parseJsonObject(proofRaw, 'proof');
              if (!decodedProof.ok) return decodedProof.error;
              if (orgReadDocumentKind(decodedProof.value) !== 'org-read-proof') {
                return errorResult('proof is not an org-read inclusion proof ({leafIndex, leafHash, treeSize, rootHash, path}).', 'INVALID_ARGUMENT', 'Pass the response body of agledger_api GET /v1/audit/org-reads/checkpoints/{id}/proof with params {"leaf":<leafIndex>}.');
              }
              let leaf: unknown = null;
              if (leafRaw !== undefined && leafRaw !== '') {
                const decodedLeaf = parseJsonObject(leafRaw, 'leaf');
                if (!decodedLeaf.ok) return decodedLeaf.error;
                leaf = orgReadLeafAt(decodedLeaf.value, (decodedProof.value as { leafIndex?: unknown }).leafIndex);
                if (leaf === null) {
                  return errorResult('leaf is not a row of GET /v1/audit/org-reads (nor a dump\'s org_admin_reads row), nor a page holding the row at the proof\'s index.', 'INVALID_ARGUMENT', 'Pass the row whose leafIndex the proof is for.');
                }
              }
              kind = 'org-read-proof';
              result = verifyOrgReadProof(decodedProof.value as unknown as OrgReadProofInput, readLog.checkpoint as OrgReadCheckpointInput, leaf as Parameters<typeof verifyOrgReadProof>[2], options);
            } else if (readLog.kind === 'checkpoint') {
              kind = 'org-read-checkpoint';
              result = verifyOrgReadCheckpoint(readLog.checkpoint as OrgReadCheckpointInput, options);
            } else {
              kind = 'org-read-log';
              result = verifyOrgReadLog(readLog.entries as Parameters<typeof verifyOrgReadLog>[0], readLog.checkpoints as Parameters<typeof verifyOrgReadLog>[1], options);
            }
            const worded = (f: { code: FailureCode; detail: string }) => ({ ...f, detail: readLogWording(f.detail) });
            const shown = { ...result, findings: result.findings.map(worded), ...(result.brokenAt !== undefined ? { brokenAt: worded(result.brokenAt) } : {}) };
            const { verdict, ...rest } = shown;
            const structured: Record<string, unknown> = { verdict, kind, summary: readLogVerdictText(kind, shown), ...rest };
            return { content: mirrorContent(structured), structuredContent: structured, isError: verdict === 'failed' };
          }

          let acknowledgements: unknown[] | undefined;
          if (readLog === null && acknowledgementsRaw !== undefined && acknowledgementsRaw !== '') {
            const decoded = parseJsonObject(acknowledgementsRaw, 'acknowledgements', { allowArray: true });
            if (!decoded.ok) return decoded.error;
            acknowledgements = Array.isArray(decoded.value) ? decoded.value : [decoded.value];
          }
          if (exportDate !== undefined && readLog === null && Number.isNaN(instantMs(exportDate))) {
            return errorResult(
              `exportDate must be an RFC 3339 instant, such as 2026-12-04T09:30:00Z (got ${exportDate}).`,
              'INVALID_ARGUMENT',
              'Pass exportDate as the time you read the export, or the last page of the walk, in RFC 3339.',
            );
          }

          if (walk !== null) {
            const what = walkWhat(walk.kind);
            // The inputs a walk does not read are refused by name, before a
            // verdict, as agledger-verify refuses them.
            if (complianceRecordsRaw !== undefined && complianceRecordsRaw !== '') {
              return errorResult(
                `complianceRecords applies to a record's audit export; a walk of ${what} is not held to compliance record bodies.`,
                'INVALID_ARGUMENT',
                'Verify the record\'s GET /v1/records/{id}/audit-export with complianceRecords.',
              );
            }
            if (walk.kind === 'bulk' && expectedEntryCount !== undefined) {
              return errorResult(
                `expectedEntryCount holds one chain's length, and a walk of ${what} holds many.`,
                'INVALID_ARGUMENT',
                'Hold a record\'s chain to a count with its GET /v1/records/{id}/audit-export, or a schema-chain walk with expectedEntryCount.',
              );
            }
            const anchorDocuments = decodedAnchorDocuments(anchorDocumentsRaw);
            if (anchorDocuments !== undefined && !Array.isArray(anchorDocuments)) return anchorDocuments;
            let checkpoints: VaultCheckpointsPage[] | undefined;
            if (checkpointsRaw !== undefined && checkpointsRaw !== '') {
              const decoded = parseJsonObject(checkpointsRaw, 'checkpoints', { allowArray: true });
              if (!decoded.ok) return decoded.error;
              const list = checkpointPageList(decoded.value);
              if (typeof list === 'string') {
                return errorResult(list, 'INVALID_ARGUMENT', 'Pass checkpoints as the JSON agledger_api (method=GET, path=/v1/audit-vault/checkpoints) returned, one page or an array of its pages.');
              }
              checkpoints = list;
            }
            const options = {
              ...shared,
              ...(exportDate !== undefined ? { exportDate } : {}),
              ...(anchorDocuments !== undefined ? { anchorDocuments } : {}),
              ...(checkpoints !== undefined ? { checkpoints } : {}),
              ...(acknowledgements !== undefined ? { acknowledgements } : {}),
            };
            const result: WalkResult =
              walk.kind === 'bulk'
                ? verifyBulkExport(walk.pages as Parameters<typeof verifyBulkExport>[0], options)
                : verifySchemaChainExport(walk.pages as Parameters<typeof verifySchemaChainExport>[0], {
                    ...options,
                    ...(expectedEntryCount !== undefined ? { expectedEntryCount } : {}),
                  });
            if (result.verdict === null || result.keyTrust === null) {
              return errorResult(
                `NO VERDICT: the walk of ${what} in ${result.walk.pages} page${result.walk.pages === 1 ? '' : 's'} holds no entries, so nothing was verified.`,
                'EMPTY_WALK',
                'A query that matches no entry has nothing to verify. Check its filters (orgId, from, to, recordId, agentId), or verify a record\'s audit export.',
                result.findings.length > 0 ? { findings: result.findings } : undefined,
              );
            }
            const { result: bounded, shortened } = boundedWalkResult(result);
            const { verdict, ...rest } = bounded;
            const structured: Record<string, unknown> = {
              verdict,
              summary: walkVerdictText({ ...result, keyTrust: result.keyTrust }, shortened),
              ...(Object.keys(shortened).length > 0 ? { listsShortened: shortened } : {}),
              ...rest,
            };
            return { content: mirrorContent(structured), structuredContent: structured, isError: verdict === 'failed' };
          }

          if (checkpointsRaw !== undefined && checkpointsRaw !== '') {
            return errorResult(
              'checkpoints applies to a walk of GET /v1/audit-vault/export or GET /v1/audit-vault/schema-chain/export pages; an audit export embeds its chain\'s latest checkpoint.',
              'INVALID_ARGUMENT',
              'Drop checkpoints: the export is held to the checkpoint it embeds.',
            );
          }
          const anchorDocuments = decodedAnchorDocuments(anchorDocumentsRaw);
          if (anchorDocuments !== undefined && !Array.isArray(anchorDocuments)) return anchorDocuments;
          let complianceRecords: Record<string, unknown> | unknown[] | undefined;
          if (complianceRecordsRaw !== undefined && complianceRecordsRaw !== '') {
            const decoded = parseJsonObject(complianceRecordsRaw, 'complianceRecords', { allowArray: true });
            if (!decoded.ok) return decoded.error;
            complianceRecords = decoded.value;
          }

          const exportInput = exportData as unknown as RecordAuditExportInput;
          const exportOptions: VerifyExportOptions = {
            ...shared,
            ...(expectedEntryCount !== undefined ? { expectedEntryCount } : {}),
            ...(anchorDocuments !== undefined ? { anchorDocuments } : {}),
            ...(exportDate !== undefined ? { exportDate } : {}),
            ...(acknowledgements !== undefined ? { acknowledgements } : {}),
            // verify-core reads the shape and throws TypeError on anything else.
            ...(complianceRecords !== undefined ? { complianceRecords: complianceRecords as VerifyExportOptions['complianceRecords'] } : {}),
          };
          // A permit's export also answers who asked for the action, who
          // decided and each use, read off the same verified chain.
          const permit = isPermitExport(exportInput) ? verifyPermitEvidence(exportInput, exportOptions) : null;
          // A permit's export is judged as a permit: a failed check is a
          // failed verdict on a chain that verifies too, and an unmet pin
          // stays a pin that was not met.
          const chain = permit?.chain ?? verifyAuditExport(exportInput, exportOptions);
          const result = permit !== null ? { ...chain, verdict: permit.verdict, valid: permit.valid } : chain;

          // verify-core's result verbatim, verdict first (`valid` alone is true
          // on a run that anchored nothing), with the verdict in words and the
          // next step as `summary`, in the one JSON text block.
          const { verdict, ...rest } = result;
          const structured: Record<string, unknown> = { verdict, summary: verifyVerdictText(result, permit), ...rest };
          if (permit !== null) {
            const { chain: _chain, verdict: _verdict, valid: _valid, ...report } = permit;
            structured['permit'] = report;
          }
          return {
            content: mirrorContent(structured),
            structuredContent: structured,
            // A pin that was not met is not a failure of the export (verdict
            // "unanchored"), nor is a signature this host could not compute
            // (verdict "unverifiable"); only a failed verdict is, which a
            // permit whose chain says something its approval does not cover
            // carries.
            isError: verdict === 'failed',
          };
        } catch (err) {
          // verify-core throws TypeError only on input it refuses (a supplied
          // key's window that is not RFC 3339, a malformed key list): that is
          // the caller's argument, not a failed verification.
          return errorResult(describeError(err), err instanceof TypeError ? 'INVALID_ARGUMENT' : 'VERIFY_FAILED');
        }
      },
    );
  }

  private registerResources(): void {
    const client = this.client;

    /**
     * Proxies GET /openapi.json at read time. Fetches the spec on every read, with no
     * local cache. Clients (Claude Desktop, etc.) surface this
     * in their resource picker, so users/agents can pull the spec into context
     * without constructing an `agledger_api` call.
     */
    this.mcp.registerResource(
      'agledger-openapi',
      'agledger://openapi',
      {
        description:
          'The AGLedger API OpenAPI 3.0 specification. Fetches live from GET /openapi.json, always current with the running API instance.',
        mimeType: 'application/json',
      },
      async () => {
        const body = await fetchDocument(client, '/openapi.json');
        return {
          contents: [
            {
              uri: 'agledger://openapi',
              mimeType: 'application/json',
              text: typeof body === 'string' ? body : JSON.stringify(body),
            },
          ],
        };
      },
    );

    /**
     * Proxies GET /llms.txt at read time. The API writes this narrative for
     * agents. Same live-fetch approach as the spec resource.
     */
    this.mcp.registerResource(
      'agledger-llms-txt',
      'agledger://llms.txt',
      {
        description:
          "The AGLedger API's agent-oriented documentation narrative (the llms.txt convention). " +
          'Prose orientation: what the product does, the vocabulary, and how records, completions, ' +
          'gates and webhooks fit together. Fetches live from GET /llms.txt. Read this before the ' +
          'OpenAPI spec if you are new to the API.',
        mimeType: 'text/plain',
      },
      async () => {
        // /llms.txt is text/plain, so the client surfaces the raw body rather
        // than a parsed object.
        const body = await fetchDocument(client, '/llms.txt');
        const text =
          typeof body === 'string'
            ? body
            : body && typeof body === 'object' && '_raw' in body
              ? String(body._raw)
              : JSON.stringify(body);
        return {
          contents: [
            {
              uri: 'agledger://llms.txt',
              mimeType: 'text/plain',
              text,
            },
          ],
        };
      },
    );
  }
}
