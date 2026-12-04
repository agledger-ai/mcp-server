import { generateKeyPairSync } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { NOT_A_RECORD_EXPORT } from '@agledger/verify-core';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createTestHarness, type TestHarness } from './harness.js';
import { evidenceLines, peerMessageLines } from '../src/server.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('undeclared tool arguments are refused, not dropped', () => {
  let harness: TestHarness;
  beforeAll(async () => {
    harness = await createTestHarness();
  });
  afterAll(async () => {
    await harness.cleanup();
  });

  it('agledger_api with `body` instead of `params` names the argument and the declared ones, and sends nothing', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = (await harness.client.callTool({
      name: 'agledger_api',
      arguments: { method: 'POST', path: '/v1/records', body: '{"type":"x"}' },
    })) as CallToolResult;

    expect(result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.code).toBe('UNKNOWN_ARGUMENT');
    expect(sc.message).toBe(
      'agledger_api does not take the argument `body`. It accepts `method`, `path`, `params`, `idempotencyKey`.',
    );
    expect(sc.suggestion).toMatch(/go in `params`/);
    expect(sc.unknownArguments).toEqual(['body']);
    expect(sc.acceptedArguments).toEqual(['method', 'path', 'params', 'idempotencyKey']);
    // Mirrored into content[] for runtimes that ignore structuredContent.
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual(sc);
  });

  it('agledger_verify refuses a misspelled argument rather than verifying without it', async () => {
    const result = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: '{"entries":[]}', keys: '{}' },
    })) as CallToolResult;
    expect(result.isError).toBe(true);
    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.code).toBe('UNKNOWN_ARGUMENT');
    expect(sc.unknownArguments).toEqual(['keys']);
    expect(String(sc.message)).toContain('`publicKeys`');
  });

  it('agledger_discover refuses arguments, since it takes none', async () => {
    const result = (await harness.client.callTool({
      name: 'agledger_discover',
      arguments: { verbose: true },
    })) as CallToolResult;
    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.code).toBe('UNKNOWN_ARGUMENT');
    expect(sc.message).toBe('agledger_discover does not take the argument `verbose`. It accepts no arguments.');
  });

  it('declared arguments still go through', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const result = (await harness.client.callTool({
      name: 'agledger_api',
      arguments: { method: 'GET', path: '/v1/records', params: '{"limit":1}' },
    })) as CallToolResult;
    expect(result.isError).toBeFalsy();
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

describe('agledger_verify federationKeys', () => {
  let harness: TestHarness;
  beforeAll(async () => {
    harness = await createTestHarness();
  });
  afterAll(async () => {
    await harness.cleanup();
  });

  it('refuses federationKeys that are not JSON', async () => {
    const result = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: '{"exportFormatVersion":"2.0","entries":[]}', federationKeys: 'hub-b=key' },
    })) as CallToolResult;
    expect(result.isError).toBe(true);
    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.code).toBe('INVALID_JSON');
    expect(String(sc.message)).toContain('federationKeys');
  });

  it('passes federationKeys to verify-core, which refuses a key that is not a federation key', async () => {
    const result = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: {
        export: '{"exportMetadata":{"recordId":"r"},"entries":[]}',
        federationKeys: '{"hub-b":"not-a-key"}',
      },
    })) as CallToolResult;
    expect(result.isError).toBe(true);
    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.code).toBe('INVALID_ARGUMENT');
    expect(String(sc.message)).toContain('not a federation public key');
  });

  it('passes a peer key history through, and verify-core refuses one in which no statement left admits the pinned key', async () => {
    const history = JSON.parse(readFileSync(new URL('./fixtures/federation-key-history/succession.json', import.meta.url), 'utf8')) as {
      hubId: string;
      statements: Array<{ payload: string; subjectSignature: string }>;
    };
    const oldest = (JSON.parse(history.statements[0]!.payload) as { subject: { publicKey: string } }).subject.publicKey;
    // A statement that does not verify takes no part, and the oldest key rests
    // only on its genesis and the succession it hands over in: spoil both.
    for (const i of [0, 1]) {
      const sig = history.statements[i]!.subjectSignature;
      history.statements[i]!.subjectSignature = (sig[0] === '0' ? '1' : '0') + sig.slice(1);
    }
    const result = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: {
        export: '{"exportMetadata":{"recordId":"r"},"entries":[]}',
        federationKeys: JSON.stringify([{ hubId: history.hubId, publicKey: oldest, history }]),
      },
    })) as CallToolResult;
    expect(result.isError).toBe(true);
    expect(String((result.structuredContent as Record<string, unknown>).message)).toMatch(/is a key the history given for it admits.*2 statement\(s\) do not verify and take no part/);
  });
});

describe('agledger_verify agentKeys', () => {
  let harness: TestHarness;
  beforeAll(async () => {
    harness = await createTestHarness();
  });
  afterAll(async () => {
    await harness.cleanup();
  });

  it('takes a single agentKeys JWK as the CLIs do, and verify-core refuses a malformed one', async () => {
    const result = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: '{"exportFormatVersion":"2.0","entries":[]}', agentKeys: '{"kty":"OKP"}' },
    })) as CallToolResult;
    expect(result.isError).toBe(true);
    expect((result.structuredContent as Record<string, unknown>).code).toBe('INVALID_ARGUMENT');
  });

  it('takes agentKeys as the {keys:[{publicKeyJwk}]} JWK Set AGLEDGER_AGENT_KEYS_FILE collects', async () => {
    const jwk = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' });
    const set = JSON.stringify({ keys: [{ publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: jwk.x }, certId: 'c1' }] });
    for (const agentKeys of [set, JSON.stringify({ kty: 'OKP', crv: 'Ed25519', x: jwk.x })]) {
      const result = (await harness.client.callTool({
        name: 'agledger_verify',
        arguments: { export: '{"exportMetadata":{"recordId":"r","exportFormatVersion":"2.0","canonicalization":"RFC8949-CDE"},"entries":[]}', agentKeys },
      })) as CallToolResult;
      expect((result.structuredContent as Record<string, unknown>).code).toBeUndefined();
    }
  });

  it('re-verifies the sealed agent signatures with the key bare or wrapped as { certId, publicKeyJwk }, as a string or a native value', async () => {
    // An unmodified Server 2.0.0 export walked by an agent on an ephemeral
    // cert, and the cert entry that agent recorded for its key.
    const LIVE = new URL('./fixtures/live-2.0.0/', import.meta.url);
    const exported = readFileSync(new URL('export-cert-lifecycle.json', LIVE), 'utf8');
    const entry = JSON.parse(readFileSync(new URL('agent-cert-key.json', LIVE), 'utf8')) as { certId: string; publicKeyJwk: Record<string, string> };
    const wrapped = { certId: entry.certId, publicKeyJwk: entry.publicKeyJwk };
    for (const agentKeys of [
      JSON.stringify([wrapped]),
      JSON.stringify(wrapped),
      JSON.stringify({ keys: [wrapped] }),
      JSON.stringify([entry.publicKeyJwk]),
      [wrapped],
    ]) {
      const result = (await harness.client.callTool({
        name: 'agledger_verify',
        arguments: { export: exported, agentKeys },
      })) as CallToolResult;
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc.code).toBeUndefined();
      expect(result.isError).toBe(false);
      expect(sc.agentSignatures).toEqual({ present: 6, verified: 6 });
      expect((sc.optionalChecks as Record<string, unknown>).agent_signature).toBe('applied');
    }
  });

  it('passes agentKeys to verify-core, which rejects a key that is not an Ed25519 JWK', async () => {
    const result = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: {
        export: JSON.stringify({
          exportMetadata: { recordId: 'r', exportFormatVersion: '2.0', canonicalization: 'RFC8949-CDE' },
          entries: [],
        }),
        agentKeys: '[{"kty":"RSA"}]',
      },
    })) as CallToolResult;
    expect(result.isError).toBe(true);
    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.code).toBe('INVALID_ARGUMENT');
    expect(String(sc.message)).toMatch(/Ed25519/);
  });
});

describe('agledger_verify peer-message summary', () => {
  it('says a key that did not match failed, not that no key was given', () => {
    expect(peerMessageLines({ present: 0, verified: 0, failed: 0, afterRetirement: 0 })).toEqual([]);
    expect(peerMessageLines({ present: 2, verified: 2, failed: 0, afterRetirement: 0 })).toEqual([]);
    expect(peerMessageLines({ present: 5, verified: 0, failed: 5, afterRetirement: 0 })).toEqual([
      '5 of 5 sealed peer messages failed CHAIN_FEDERATION_WIRE_INVALID.',
    ]);
    const mixed = peerMessageLines({ present: 5, verified: 1, failed: 2, afterRetirement: 0 });
    expect(mixed[0]).toBe('2 of 5 sealed peer messages failed CHAIN_FEDERATION_WIRE_INVALID.');
    expect(mixed[1]).toMatch(/^2 of 5 sealed peer messages were hashed and matched to their entry but their peer signature was not checked/);
    expect(peerMessageLines({ present: 2, verified: 2, failed: 0, afterRetirement: 1 })).toEqual([
      "1 of 2 sealed peer messages the peer signed under a key it had already retired: in order when the receiver's federation.peer_revoked audit entry for the peer comes after them.",
    ]);
  });
});

describe('agledger_verify evidence summary', () => {
  it('is silent when every inlined body re-bound, and names a failure and a body it could not re-bind', () => {
    expect(evidenceLines({ present: 0, verified: 0, clientHashed: 0, failed: 0 })).toEqual([]);
    expect(evidenceLines({ present: 2, verified: 2, clientHashed: 0, failed: 0 })).toEqual([]);
    const lines = evidenceLines({ present: 3, verified: 1, clientHashed: 1, failed: 1 });
    expect(lines[0]).toBe('1 of 3 inlined evidence bodies failed CHAIN_EVIDENCE_BINDING_MISMATCH: they do not hash to the evidenceHash or payloadHash their entry signs.');
    expect(lines[1]).toMatch(/^1 of 3 inlined evidence bodies are on an encrypted-mode completion/);
  });
});

describe('agledger_verify on a page of a cross-record export', () => {
  let harness: TestHarness;
  beforeAll(async () => {
    harness = await createTestHarness();
  });
  afterAll(async () => {
    await harness.cleanup();
  });

  // The page shapes of GET /v1/audit-vault/export and GET /v1/audit-vault/schema-chain/export.
  const entry = { position: 1, entryType: 'RECORD_CREATED', payload: {}, payloadHash: 'a'.repeat(64), previousHash: null };
  const exportMetadata = { orgId: 'org-1', exportedAt: '2026-12-01T00:00:00.000Z', totalEntries: 1, exportFormatVersion: '1.0' };
  const verificationGuide = { algorithm: 'SHA-256' };
  const pages = {
    bulk: { data: [entry], exportMetadata, chainMetadata: { firstPosition: 1, lastPosition: 1, hashChainValid: true }, verificationGuide, hasMore: false },
    'schema-chain': {
      data: [entry],
      exportMetadata,
      chainMetadata: { chain: 'schema-registry', orgId: 'org-1', checkpointKey: 'schema-registry:org-1', firstPosition: 1, lastPosition: 1, totalEntries: 1 },
      verificationGuide,
      hasMore: false,
    },
  } as const;

  it.each(['bulk', 'schema-chain'] as const)('refuses a %s page by name as an invalid export, with no verdict', async (kind) => {
    for (const exported of [JSON.stringify(pages[kind]), pages[kind]]) {
      const result = (await harness.client.callTool({
        name: 'agledger_verify',
        arguments: { export: exported },
      })) as CallToolResult;
      expect(result.isError).toBe(true);
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc).toEqual({
        error: true,
        code: 'INVALID_EXPORT',
        message: NOT_A_RECORD_EXPORT[kind],
        suggestion: 'Call agledger_api with method=GET and path=/v1/records/{id}/audit-export, then pass the response body as the `export` argument.',
      });
      expect(sc).not.toHaveProperty('verdict');
    }
  });
});
