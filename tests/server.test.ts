import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateKeyPairSync, hash, sign, type KeyObject } from 'node:crypto';
import { encode as cborEncode, rfc8949EncodeOptions } from 'cborg';
import type { Tool, CallToolResult } from '@modelcontextprotocol/server';
import { pinPredatesDetail } from '@agledger/verify-core';
import { createTestHarness, type TestHarness } from './harness.js';

const HERE = import.meta.dirname;

// In-test COSE_Sign1 envelope builder (format 2.0). Mirrors the engine
// encoder's Sig_structure construction (RFC 9052 §4.4) deterministically.
function buildChainProtectedHeader(position: number, previousHash: string | null, coseAlg = -8): Uint8Array {
  const chainMap = new Map<number, unknown>();
  chainMap.set(1, position);
  chainMap.set(2, previousHash === null ? null : Buffer.from(previousHash, 'hex'));
  const header = new Map<number, unknown>();
  // alg (label 1, EdDSA) is load-bearing since the verifier floor: the engine
  // always writes it, and a missing alg is a tamper-class failure.
  header.set(1, coseAlg);
  header.set(-65537, chainMap);
  return cborEncode(header, rfc8949EncodeOptions);
}

function buildCoseSign1(
  privateKey: KeyObject,
  position: number,
  previousHash: string | null,
  payload: Record<string, unknown>,
  coseAlg = -8,
): Uint8Array {
  const protectedBstr = buildChainProtectedHeader(position, previousHash, coseAlg);
  const payloadBstr = cborEncode(payload, rfc8949EncodeOptions);
  const toBeSigned = cborEncode(
    ['Signature1', protectedBstr, new Uint8Array(0), payloadBstr],
    rfc8949EncodeOptions,
  );
  // ES512 (-36) is ECDSA over SHA-512 as raw r||s; EdDSA takes no digest.
  const signature = coseAlg === -36
    ? sign('sha512', toBeSigned, { key: privateKey, dsaEncoding: 'ieee-p1363' })
    : sign(null, toBeSigned, privateKey);
  const inner = cborEncode(
    [protectedBstr, new Map(), payloadBstr, new Uint8Array(signature)],
    rfc8949EncodeOptions,
  );
  const tagged = new Uint8Array(inner.length + 1);
  tagged[0] = 0xd2;
  tagged.set(inner, 1);
  return tagged;
}

interface TestKeypair {
  publicKeyBase64: string;
  privateKey: KeyObject;
  keyId: string;
  /** COSE alg the envelopes carry: -8 (EdDSA), or -36 for an ES512 key. */
  coseAlg?: number;
}

function makeTestKeypair(keyId = 'vault-key-1', alg: 'Ed25519' | 'ES512' = 'Ed25519'): TestKeypair {
  const { publicKey, privateKey } = alg === 'ES512' ? generateKeyPairSync('ec', { namedCurve: 'secp521r1' }) : generateKeyPairSync('ed25519');
  const der = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  return { publicKeyBase64: der.toString('base64'), privateKey, keyId, ...(alg === 'ES512' ? { coseAlg: -36 } : {}) };
}

const ENTRY_TYPE = 'RECORD_STATE_CHANGE';

function buildEntry(
  kp: TestKeypair,
  position: number,
  previousHash: string | null,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  // Sign a faithful in-toto v1 Statement: the engine signs `{ predicate: ... }`
  // where the predicate is the canonical projection of the entry. The binding check
  // re-derives this from recordId/entryType/payload; the envelope must
  // carry it or every entry trips CHAIN_PAYLOAD_BINDING_MISMATCH.
  const recordId = typeof payload.recordId === 'string' ? payload.recordId : 'REC-test-001';
  const predicate = { record_id: recordId, entry_type: ENTRY_TYPE, payload };
  const envelope = buildCoseSign1(kp.privateKey, position, previousHash, { predicate }, kp.coseAlg);
  return {
    position,
    chainPosition: position,
    timestamp: '2026-04-17T00:00:00Z',
    createdAt: '2026-04-17T00:00:00Z',
    recordId,
    entryType: ENTRY_TYPE,
    payload,
    integrity: {
      payloadHash: hash('sha256', envelope, 'hex'),
      previousHash,
      coseSign1: Buffer.from(envelope).toString('base64'),
      signingKeyId: kp.keyId,
      valid: true,
    },
  };
}

function makeTestExport(kp: TestKeypair = makeTestKeypair(), recordId = 'REC-test-001'): Record<string, unknown> {
  const e1 = buildEntry(kp, 1, null, { event: 'record_created', recordId });
  const e2 = buildEntry(kp, 2, (e1.integrity as { payloadHash: string }).payloadHash, { event: 'record_activated', recordId });
  const e3 = buildEntry(kp, 3, (e2.integrity as { payloadHash: string }).payloadHash, { event: 'completion_submitted', recordId });
  return {
    exportMetadata: {
      recordId,
      orgId: 'org-001',
      type: 'notarize-generic-v1',
      exportDate: '2026-04-17T00:00:00Z',
      totalEntries: 3,
      chainIntegrity: true,
      exportFormatVersion: '2.0',
      canonicalization: 'RFC8949-CDE',
      signingPublicKey: kp.publicKeyBase64,
      signingPublicKeys: { [kp.keyId]: kp.publicKeyBase64 },
    },
    entries: [e1, e2, e3],
  };
}

function makeTamperedPayload(): Record<string, unknown> {
  const kp = makeTestKeypair();
  const exp = makeTestExport(kp);
  const entry = (exp.entries as Array<Record<string, unknown>>)[1]!;
  const raw = Buffer.from((entry.integrity as { coseSign1: string }).coseSign1, 'base64');
  raw[10] = raw[10]! ^ 0x01;
  (entry.integrity as { coseSign1: string }).coseSign1 = raw.toString('base64');
  return exp;
}

function makeBrokenChain(): Record<string, unknown> {
  const kp = makeTestKeypair();
  const exp = makeTestExport(kp);
  const entry = (exp.entries as Array<Record<string, unknown>>)[1]!;
  (entry.integrity as { previousHash: string }).previousHash = 'f'.repeat(64);
  return exp;
}

function assertContentMirrorsStructured(result: CallToolResult): void {
  expect(result.content).toBeDefined();
  expect(result.content!.length).toBeGreaterThan(0);
  const block = result.content![0] as { type: string; text: string };
  expect(block.type).toBe('text');
  expect(block.text.length).toBeGreaterThan(0);
  expect(JSON.parse(block.text)).toEqual(result.structuredContent);
}

let harness: TestHarness;
let tools: Tool[];

beforeAll(async () => {
  harness = await createTestHarness();
  ({ tools } = await harness.client.listTools());
});

afterAll(async () => {
  await harness.cleanup();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('tool registration', () => {
  it('registers exactly 3 tools', () => {
    expect(tools).toHaveLength(3);
  });

  it('registers agledger_discover', () => {
    const tool = tools.find((t) => t.name === 'agledger_discover');
    expect(tool).toBeDefined();
    expect(tool!.description).toContain('health');
    expect(tool!.description).toContain('identity');
    expect(tool!.description).toContain('quickstart');
  });

  it('registers agledger_api', () => {
    const tool = tools.find((t) => t.name === 'agledger_api');
    expect(tool).toBeDefined();
    expect(tool!.description).toContain('nextSteps');
    expect(tool!.description).toContain('/v1/');
    expect(tool!.description).toContain('/v1/schemas');
    expect(tool!.description).toContain('/v1/records');
  });

  it('registers agledger_verify', () => {
    const tool = tools.find((t) => t.name === 'agledger_verify');
    expect(tool).toBeDefined();
    expect(tool!.description).toContain('offline');
    expect(tool!.description).toContain('Ed25519');
    expect(tool!.description).toContain('audit-export');
  });
});

describe('resource registration', () => {
  it('registers the agledger://openapi resource', async () => {
    const { resources } = await harness.client.listResources();
    const openapi = resources.find((r) => r.uri === 'agledger://openapi');
    expect(openapi).toBeDefined();
    expect(openapi!.mimeType).toBe('application/json');
    expect(openapi!.description).toContain('OpenAPI');
  });

  it('reads the openapi resource by proxying to GET /openapi.json', async () => {
    const spec = { openapi: '3.0.3', info: { title: 'AGLedger API' }, paths: {} };
    const mockFetch = vi.fn().mockResolvedValueOnce(
      Response.json(spec, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', mockFetch);

    const result = await harness.client.readResource({ uri: 'agledger://openapi' });
    expect(result.contents).toHaveLength(1);
    const content = result.contents[0];
    expect(content.uri).toBe('agledger://openapi');
    expect(content.mimeType).toBe('application/json');
    expect(JSON.parse(content.text as string)).toEqual(spec);

    // Confirm the proxy hit the right endpoint
    const url = mockFetch.mock.calls[0][0] as string;
    expect(url).toContain('/openapi.json');
  });

  it('surfaces upstream failure when /openapi.json is not reachable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response('not found', {
          status: 404,
          headers: { 'content-type': 'text/plain' },
        }),
      ),
    );

    await expect(harness.client.readResource({ uri: 'agledger://openapi' })).rejects.toThrow();
  });

  // The llms.txt narrative is offered as a resource beside the OpenAPI spec.
  it('registers the agledger://llms.txt resource', async () => {
    const { resources } = await harness.client.listResources();
    const llms = resources.find((r) => r.uri === 'agledger://llms.txt');
    expect(llms).toBeDefined();
    expect(llms!.mimeType).toBe('text/plain');
    expect(llms!.description).toContain('llms.txt');
  });

  it('reads the llms.txt resource by proxying to GET /llms.txt', async () => {
    const narrative = '# AGLedger\n\nChange control for AI agents.\n';
    const mockFetch = vi.fn().mockResolvedValueOnce(
      new Response(narrative, {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      }),
    );
    vi.stubGlobal('fetch', mockFetch);

    const result = await harness.client.readResource({ uri: 'agledger://llms.txt' });
    expect(result.contents).toHaveLength(1);
    const content = result.contents[0];
    expect(content.uri).toBe('agledger://llms.txt');
    expect(content.mimeType).toBe('text/plain');
    expect(content.text).toContain('AGLedger');

    expect(mockFetch.mock.calls[0][0] as string).toContain('/llms.txt');
  });

  it('surfaces upstream failure when /llms.txt is not reachable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(new Response('nope', { status: 404 })),
    );
    await expect(harness.client.readResource({ uri: 'agledger://llms.txt' })).rejects.toThrow();
  });
});

describe('agledger_discover', () => {
  it('returns health and identity on success', async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ status: 'ok', version: '1.0.0' }, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({ agentId: 'agent-1', scopes: ['records:read'] }, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', mockFetch);

    const result = (await harness.client.callTool({
      name: 'agledger_discover',
      arguments: {},
    })) as CallToolResult;

    expect(result.isError).toBeFalsy();
    assertContentMirrorsStructured(result);
    const content = result.structuredContent as Record<string, unknown>;
    expect(content.health).toEqual({ status: 'ok', version: '1.0.0' });
    expect(content.identity).toEqual({ agentId: 'agent-1', scopes: ['records:read'] });

    // Quickstart workflow is always present
    const quickstart = content.quickstart as { steps: Array<{ step: number; path: string }> };
    expect(quickstart.steps).toHaveLength(4);
    expect(quickstart.steps[0].path).toBe('/v1/schemas');
    expect(quickstart.steps[2].path).toBe('/v1/records');

    // Docs hints always present: point at live API discovery and the openapi resource.
    const docs = content.docs as {
      openapi: string;
      openapiResource: string;
      narrative: string;
      narrativeResource: string;
      description: string;
    };
    expect(docs.openapi).toBe('/openapi.json');
    expect(docs.openapiResource).toBe('agledger://openapi');
    expect(docs.description).toContain('nextSteps');

    // discover must name the llms.txt narrative, not just OpenAPI.
    expect(docs.narrative).toBe('/llms.txt');
    expect(docs.narrativeResource).toBe('agledger://llms.txt');
    expect(docs.description).toContain('llms.txt');
  });

  it('returns partial results when one call fails', async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ status: 'ok' }, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockRejectedValueOnce(new TypeError('fetch failed'));
    vi.stubGlobal('fetch', mockFetch);

    const result = await harness.client.callTool({ name: 'agledger_discover', arguments: {} });

    expect(result.isError).toBeFalsy();
    const content = result.structuredContent as Record<string, unknown>;
    expect(content.health).toEqual({ status: 'ok' });
    expect(content.identity).toEqual({ error: 'fetch failed' });
  });
});

describe('agledger_api', () => {
  it('passes through successful GET response', async () => {
    const apiResponse = {
      data: [{ id: 'r-1', status: 'ACTIVE' }],
      nextSteps: [{ action: 'Get record', method: 'GET', href: '/records/r-1' }],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        Response.json(apiResponse, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );

    const result = (await harness.client.callTool({
      name: 'agledger_api',
      arguments: { method: 'GET', path: '/records', params: { limit: 10 } },
    })) as CallToolResult;

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(apiResponse);
    assertContentMirrorsStructured(result);
  });

  it('passes through POST body', async () => {
    const apiResponse = { id: 'r-2', status: 'CREATED' };
    const mockFetch = vi.fn().mockResolvedValueOnce(
      Response.json(apiResponse, {
        status: 201,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', mockFetch);

    await harness.client.callTool({
      name: 'agledger_api',
      arguments: {
        method: 'POST',
        path: '/records',
        params: { type: 'notarize-generic-v1', platform: 'test' },
      },
    });

    const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/records');
    expect(options.method).toBe('POST');
    expect(JSON.parse(options.body as string)).toEqual({
      type: 'notarize-generic-v1',
      platform: 'test',
    });
  });

  it('forwards full API error body', async () => {
    const errorBody = {
      detail: 'Record not found',
      code: 'NOT_FOUND',
      docUrl: 'https://www.agledger.ai/docs/errors/NOT_FOUND',
      suggestion: 'Check the record ID and try again.',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        Response.json(errorBody, {
          status: 404,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );

    const result = (await harness.client.callTool({
      name: 'agledger_api',
      arguments: { method: 'GET', path: '/records/bad-id' },
    })) as CallToolResult;

    expect(result.isError).toBe(true);
    assertContentMirrorsStructured(result);
    const content = result.structuredContent as Record<string, unknown>;
    expect(content.docUrl).toBe('https://www.agledger.ai/docs/errors/NOT_FOUND');
    expect(content.suggestion).toBe('Check the record ID and try again.');
  });

  it('forwards 403 with missingScopes', async () => {
    const errorBody = {
      detail: 'Insufficient permissions',
      code: 'FORBIDDEN',
      missingScopes: ['records:write'],
      suggestion: 'Request records:write scope on your API key.',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        Response.json(errorBody, {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );

    const result = await harness.client.callTool({
      name: 'agledger_api',
      arguments: { method: 'POST', path: '/records', params: {} },
    });

    expect(result.isError).toBe(true);
    const content = result.structuredContent as Record<string, unknown>;
    expect(content.missingScopes).toEqual(['records:write']);
  });

  it('rejects path not starting with / with recovery directive', async () => {
    const result = await harness.client.callTool({
      name: 'agledger_api',
      arguments: { method: 'GET', path: 'records' },
    });

    expect(result.isError).toBe(true);
    const content = result.structuredContent as Record<string, unknown>;
    expect(content.code).toBe('PATH_INVALID');
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    expect(text).toContain('/v1/');
    expect(text).toContain('agledger_discover');
    expect(content.suggestion).toBeDefined();
  });

  it('rejects a path containing control characters before building the request', async () => {
    const result = await harness.client.callTool({
      name: 'agledger_api',
      arguments: { method: 'GET', path: '/v1/re\ncords' },
    });

    expect(result.isError).toBe(true);
    const content = result.structuredContent as Record<string, unknown>;
    expect(content.code).toBe('PATH_INVALID');
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    expect(text).toContain('control characters');
  });

  it('rejects a protocol-relative path (//, which would resolve off-origin and leak the API key)', async () => {
    const mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);

    const result = await harness.client.callTool({
      name: 'agledger_api',
      arguments: { method: 'GET', path: '//evil.com/x' },
    });

    expect(result.isError).toBe(true);
    const content = result.structuredContent as Record<string, unknown>;
    expect(content.code).toBe('PATH_INVALID');
    expect(content.message).toContain('//');
    // No request must be made off-origin.
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('forwards API error body verbatim when suggestion is missing (no MCP-side enrichment)', async () => {
    // Thin-passthrough contract: the API owns error guidance. The MCP must not
    // inject a suggestion or any other field the API didn't return.
    const errorBody = {
      detail: 'Invalid Record type',
      code: 'BAD_REQUEST',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        Response.json(errorBody, {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );

    const result = await harness.client.callTool({
      name: 'agledger_api',
      arguments: { method: 'POST', path: '/v1/records', params: { type: 'INVALID' } },
    });

    expect(result.isError).toBe(true);
    const content = result.structuredContent as Record<string, unknown>;
    expect(content).toEqual({ ...errorBody, httpStatus: 400 }); // the HTTP status is the only addition
    expect(content.suggestion).toBeUndefined();
  });

  it('preserves existing API suggestion without overwriting', async () => {
    const errorBody = {
      detail: 'Record not found',
      code: 'NOT_FOUND',
      suggestion: 'The record may have been deleted.',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        Response.json(errorBody, {
          status: 404,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );

    const result = await harness.client.callTool({
      name: 'agledger_api',
      arguments: { method: 'GET', path: '/v1/records/bad-id' },
    });

    expect(result.isError).toBe(true);
    const content = result.structuredContent as Record<string, unknown>;
    expect(content.suggestion).toBe('The record may have been deleted.');
  });

  it('handles network errors with recovery directive', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValueOnce(new TypeError('fetch failed: DNS resolution failed')),
    );

    const result = await harness.client.callTool({
      name: 'agledger_api',
      arguments: { method: 'GET', path: '/health' },
    });

    expect(result.isError).toBe(true);
    const content = result.structuredContent as Record<string, unknown>;
    expect(content.code).toBe('NETWORK_ERROR');
    expect(content.suggestion).toContain('/health');
  });

  it('handles timeout with recovery directive', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockRejectedValueOnce(
          Object.assign(new DOMException('The operation was aborted', 'AbortError'), {}),
        ),
    );

    const result = await harness.client.callTool({
      name: 'agledger_api',
      arguments: { method: 'GET', path: '/health' },
    });

    expect(result.isError).toBe(true);
    const content = result.structuredContent as Record<string, unknown>;
    expect(content.code).toBe('TIMEOUT');
    expect(content.suggestion).toContain('Retry');
  });

  it('a POST timeout carries the generated key it sent and says to retry with it', async () => {
    const mockFetch = vi.fn().mockRejectedValueOnce(new DOMException('aborted', 'AbortError'));
    vi.stubGlobal('fetch', mockFetch);

    const result = await harness.client.callTool({
      name: 'agledger_api',
      arguments: { method: 'POST', path: '/v1/records', params: '{"type":"t"}' },
    });

    const sent = (mockFetch.mock.calls[0]![1] as { headers: Record<string, string> }).headers['Idempotency-Key'];
    expect(sent).toBeTruthy();
    const content = result.structuredContent as Record<string, unknown>;
    expect(content.code).toBe('TIMEOUT');
    expect(content.idempotencyKey).toBe(sent);
    expect(content.suggestion).toContain(`idempotencyKey "${sent}"`);
    expect(content.suggestion).toContain('--timeout <seconds>');
  });

  it('a POST timeout carries the caller-supplied key, and a connection failure does too', async () => {
    const mockFetch = vi
      .fn()
      .mockRejectedValueOnce(new DOMException('aborted', 'AbortError'))
      .mockRejectedValueOnce(new TypeError('fetch failed'));
    vi.stubGlobal('fetch', mockFetch);

    for (const code of ['TIMEOUT', 'NETWORK_ERROR']) {
      const result = await harness.client.callTool({
        name: 'agledger_api',
        arguments: { method: 'POST', path: '/v1/records', params: '{}', idempotencyKey: 'my-key-1' },
      });
      const content = result.structuredContent as Record<string, unknown>;
      expect(content.code).toBe(code);
      expect(content.idempotencyKey).toBe('my-key-1');
      expect(content.suggestion).toContain('idempotencyKey "my-key-1"');
    }
  });

  it('a read timeout names no key, because none was sent', async () => {
    const mockFetch = vi.fn().mockRejectedValueOnce(new DOMException('aborted', 'AbortError'));
    vi.stubGlobal('fetch', mockFetch);

    const result = await harness.client.callTool({
      name: 'agledger_api',
      arguments: { method: 'GET', path: '/v1/records' },
    });

    const content = result.structuredContent as Record<string, unknown>;
    expect(content.code).toBe('TIMEOUT');
    expect(content).not.toHaveProperty('idempotencyKey');
    expect(content.suggestion).not.toContain('idempotencyKey "');
  });

  it('handles non-JSON responses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response('<html>Bad Gateway</html>', {
          status: 502,
          headers: { 'content-type': 'text/html' },
        }),
      ),
    );

    const result = await harness.client.callTool({
      name: 'agledger_api',
      arguments: { method: 'GET', path: '/health' },
    });

    expect(result.isError).toBe(true);
    const content = result.structuredContent as Record<string, unknown>;
    expect(content._raw).toBe('<html>Bad Gateway</html>');
    expect(content._contentType).toBe('text/html');
  });

  it('returns a successful text response (the html audit export) as the Server sent it', async () => {
    const html = '<!doctype html>\n<script type="application/json" id="agledger-audit-export">{"a":1}</script>\n';
    const mockFetch = vi.fn().mockResolvedValueOnce(
      new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }),
    );
    vi.stubGlobal('fetch', mockFetch);

    const result = await harness.client.callTool({
      name: 'agledger_api',
      arguments: { method: 'GET', path: '/v1/records/r1/audit-export', params: '{"format":"html"}' },
    });

    expect(result.isError).toBeFalsy();
    expect((result.content as { text: string }[])[0].text).toBe(html);
    expect((result.structuredContent as Record<string, unknown>)._raw).toBe(html);
    expect(decodeURIComponent(mockFetch.mock.calls[0][0] as string)).toContain('format=html');
  });

  it('sends the numeric bounds and producedBy filters in bracket form', async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce(
      Response.json({ data: [] }, { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    vi.stubGlobal('fetch', mockFetch);

    await harness.client.callTool({
      name: 'agledger_api',
      arguments: {
        method: 'GET',
        path: '/v1/records/counts',
        params: JSON.stringify({
          criteriaGte: { amount: 500 },
          metadataLt: { score: '0.5' },
          producedBy: { modelId: 'm-1' },
          groupBy: 'status,type',
        }),
      },
    });

    const url = decodeURIComponent(mockFetch.mock.calls[0][0] as string);
    expect(url).toContain('criteriaGte[amount]=500');
    expect(url).toContain('metadataLt[score]=0.5');
    expect(url).toContain('producedBy[modelId]=m-1');
    expect(url).toContain('groupBy=status,type');
    expect(url).not.toContain('[object Object]');
  });

  it('refuses a params value nested below the bracket form, and sends nothing', async () => {
    const mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);

    const result = await harness.client.callTool({
      name: 'agledger_api',
      arguments: { method: 'GET', path: '/v1/records/search', params: JSON.stringify({ criteriaGte: { amount: { min: 1 } } }) },
    });

    expect(result.isError).toBe(true);
    expect((result.structuredContent as Record<string, unknown>).code).toBe('INVALID_ARGUMENT');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('sends query params for GET requests', async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce(
      Response.json({ data: [] }, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', mockFetch);

    await harness.client.callTool({
      name: 'agledger_api',
      arguments: {
        method: 'GET',
        path: '/records/search',
        params: { status: 'ACTIVE', limit: 20 },
      },
    });

    const url = new URL(mockFetch.mock.calls[0][0] as string);
    expect(url.searchParams.get('status')).toBe('ACTIVE');
    expect(url.searchParams.get('limit')).toBe('20');
  });
});

describe('agledger_verify', () => {
  it('verifies a valid audit export offline', async () => {
    const result = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: makeTestExport() },
    })) as CallToolResult;

    expect(result.isError).toBeFalsy();
    assertContentMirrorsStructured(result);
    const content = result.structuredContent as Record<string, unknown>;
    expect(content.valid).toBe(true);
    expect(content.verifiedEntries).toBe(3);
    expect(content.totalEntries).toBe(3);
  });

  it('returns brokenAt for tampered payload', async () => {
    const result = await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: makeTamperedPayload() },
    });

    expect(result.isError).toBe(true);
    const content = result.structuredContent as Record<string, unknown>;
    expect(content.valid).toBe(false);
    expect((content.brokenAt as Record<string, unknown>).position).toBe(2);
    expect((content.brokenAt as Record<string, unknown>).code).toBe('CHAIN_HASH_MISMATCH');
  });

  it('returns brokenAt for broken chain', async () => {
    const result = await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: makeBrokenChain() },
    });

    expect(result.isError).toBe(true);
    const content = result.structuredContent as Record<string, unknown>;
    expect((content.brokenAt as Record<string, unknown>).code).toBe('CHAIN_LINK_BROKEN');
  });

  it('reports a permit\'s evidence beside the chain result, and sets isError when the two disagree', async () => {
    // An export a Server served, unmodified.
    const permitExport = () => JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'permits', 'redeemed-export.json'), 'utf8'));
    const result = (await harness.client.callTool({ name: 'agledger_verify', arguments: { export: permitExport() } })) as CallToolResult;
    expect(result.isError).toBeFalsy();
    assertContentMirrorsStructured(result);
    const content = result.structuredContent as Record<string, unknown>;
    expect(content.valid).toBe(true);
    const permit = content.permit as Record<string, unknown> & { checks: Array<{ name: string; passed: boolean }>; redemptions: unknown[] };
    expect(permit).toMatchObject({ overall: 'consistent', lastEntryStatus: 'REDEEMED', decision: { outcome: 'approved' }, requestedBy: { subject: 'user:alice@example.com' } });
    expect(permit.redemptions).toHaveLength(1);
    expect(permit.checks.map((c) => c.name)).toEqual([
      'chain_intact',
      'decider_is_separate',
      'action_digest_consistent',
      'redemptions_within_approval',
      'redemption_numbers_complete',
      'no_redemption_after_end',
    ]);
    expect(permit.checks.every((c) => c.passed)).toBe(true);
    // The chain result is the report's own top level, once.
    expect(permit).not.toHaveProperty('chain');

    const changed = permitExport();
    changed.entries.at(-1).payload.redemptionNumber = 2;
    const failed = (await harness.client.callTool({ name: 'agledger_verify', arguments: { export: changed } })) as CallToolResult;
    expect(failed.isError).toBe(true);
    expect(((failed.structuredContent as Record<string, unknown>).permit as Record<string, unknown>).overall).toBe('inconsistent');

    // A check that fails on a chain that verifies under the pinned key is a failed verdict, never PASS.
    const overRedeemed = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'permits', 'over-redeemed-resigned-export.json'), 'utf8'));
    const over = (await harness.client.callTool({ name: 'agledger_verify', arguments: { export: overRedeemed, trustAnchors: [overRedeemed.exportMetadata.anchoredFrom] } })) as CallToolResult;
    expect(over.isError).toBe(true);
    const overContent = over.structuredContent as Record<string, unknown> & { summary: string };
    expect(overContent).toMatchObject({ verdict: 'failed', valid: false, keyTrust: { status: 'walked' }, permit: { overall: 'inconsistent', failedChecks: ['redemption_numbers_complete'] } });
    expect(overContent.summary).toMatch(/^Verdict: FAIL\. What the entries say about the permit does not hold: redemption_numbers_complete failed\./);
    expect(overContent.summary).not.toContain('PASS');

    // A pin that is not this Server's is a pin that was not met, as on any export.
    const unmet = (await harness.client.callTool({ name: 'agledger_verify', arguments: { export: permitExport(), trustAnchors: [`sha256:${'0'.repeat(64)}`] } })) as CallToolResult;
    expect(unmet.isError).toBe(false);
    expect(unmet.structuredContent).toMatchObject({ verdict: 'unanchored', permit: { overall: 'unproven', failedChecks: [] } });

    // An export nothing holds the end of gives no standing status.
    const cut = permitExport();
    cut.entries.splice(2);
    cut.exportMetadata.totalEntries = 2;
    delete cut.exportMetadata.checkpointEvidence;
    const open = ((await harness.client.callTool({ name: 'agledger_verify', arguments: { export: cut } })) as CallToolResult).structuredContent as Record<string, unknown> & { summary: string };
    expect(open.permit).toMatchObject({ status: null, lastEntryStatus: 'APPROVED', tail: { pinned: false } });
    expect(open.summary).toContain('APPROVED at the last entry this export holds, and a later entry (a revocation, say) is not ruled out');
    const held = ((await harness.client.callTool({ name: 'agledger_verify', arguments: { export: cut, expectedEntryCount: 2 } })) as CallToolResult).structuredContent as Record<string, unknown> & { summary: string };
    expect(held.permit).toMatchObject({ status: 'APPROVED', tail: { pinned: true, by: 'expected_entry_count' } });
    expect(held.summary).toContain('status APPROVED.');
    const unmetCount = (await harness.client.callTool({ name: 'agledger_verify', arguments: { export: cut, expectedEntryCount: 3 } })) as CallToolResult;
    expect(unmetCount.isError).toBe(true);
    expect((unmetCount.structuredContent as Record<string, unknown>).permit).toMatchObject({ status: null, tail: { pinned: false, by: null } });

    // An export that is not a permit's carries no permit.
    const plain = (await harness.client.callTool({ name: 'agledger_verify', arguments: { export: makeTestExport() } })) as CallToolResult;
    expect(plain.structuredContent).not.toHaveProperty('permit');
  });

  it('holds the chain to an embedded checkpoint and verifies Receipts', async () => {
    const fixture = (n: string) => JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'evidence-4.0.0', n), 'utf8'));
    const call = async (n: string) =>
      (await harness.client.callTool({ name: 'agledger_verify', arguments: { export: fixture(n) } })) as CallToolResult;

    const ok = await call('checkpoint.json');
    expect(ok.isError).toBeFalsy();
    expect((ok.structuredContent as Record<string, unknown>).checkpointEvidence).toEqual({ position: 5, state: 'verified' });
    expect(JSON.stringify(ok.content)).toContain('Checkpoint: the signed checkpoint at position 5 verified');

    const cut = await call('checkpoint-cut.json');
    expect(cut.isError).toBe(true);
    expect(((cut.structuredContent as Record<string, unknown>).brokenAt as Record<string, unknown>).code).toBe('CHECKPOINT_ROW_MISSING');

    const receipts = await call('receipts.json');
    expect((receipts.structuredContent as Record<string, unknown>).receipts).toEqual({ present: 5, verified: 5 });
    const swapped = await call('receipts-swapped.json');
    expect(((swapped.structuredContent as Record<string, unknown>).brokenAt as Record<string, unknown>).code).toBe('RECEIPT_INVALID');
  });

  it('makes no API calls (fully offline)', async () => {
    const mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);

    await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: makeTestExport() },
    });

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('accepts publicKeys override', async () => {
    const kp = makeTestKeypair();
    const exp = makeTestExport(kp);
    // Strip embedded keys; supply via publicKeys override.
    (exp.exportMetadata as Record<string, unknown>).signingPublicKeys = undefined;
    (exp.exportMetadata as Record<string, unknown>).signingPublicKey = null;
    const result = await harness.client.callTool({
      name: 'agledger_verify',
      arguments: {
        export: exp,
        publicKeys: { [kp.keyId]: kp.publicKeyBase64 },
      },
    });

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as Record<string, unknown>).valid).toBe(true);
  });

  it('accepts the raw GET /v1/verification-keys envelope as publicKeys', async () => {
    const kp = makeTestKeypair();
    const exp = makeTestExport(kp);
    // Independent-audit path: strip embedded keys, supply out-of-band.
    (exp.exportMetadata as Record<string, unknown>).signingPublicKeys = undefined;
    (exp.exportMetadata as Record<string, unknown>).signingPublicKey = null;
    // The exact envelope an MCP agent gets from `agledger_api GET /v1/verification-keys`.
    const verificationKeysEnvelope = {
      data: [{ keyId: kp.keyId, publicKey: kp.publicKeyBase64, status: 'active' }],
      canonicalization: 'RFC8949-CDE',
      payloadFormat: 'in-toto-v1',
    };
    const result = await harness.client.callTool({
      name: 'agledger_verify',
      arguments: {
        export: exp,
        publicKeys: verificationKeysEnvelope,
        requireSuppliedKeys: true,
      },
    });

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as Record<string, unknown>).valid).toBe(true);
  });

  const pinOf = (kp: TestKeypair): string =>
    `sha256:${hash('sha256', Buffer.from(kp.publicKeyBase64, 'base64'), 'hex')}`;
  const verdictOf = (result: CallToolResult): string => {
    // One text block, the JSON of structuredContent, which carries the verdict in words as `summary`.
    expect(result.content).toHaveLength(1);
    expect(JSON.parse((result.content![0] as { text: string }).text)).toEqual(result.structuredContent);
    return (result.structuredContent as { summary: string }).summary;
  };

  it('without trustAnchors, reports no_anchor and a verdict that is not a clean pass', async () => {
    const result = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: makeTestExport() },
    })) as CallToolResult;

    expect(result.isError).toBeFalsy();
    assertContentMirrorsStructured(result);
    const content = result.structuredContent as { valid: boolean; keyTrust: { status: string }; optionalChecks: Record<string, string> };
    expect(content.valid).toBe(true);
    expect(content.keyTrust.status).toBe('no_anchor');
    expect(content.optionalChecks.key_anchoring).toBe('skipped_no_input');
    expect((result.structuredContent as { verdict: string }).verdict).toBe('unanchored');
    const verdict = verdictOf(result);
    expect(verdict).toContain('Verdict: VERIFIED, NOT ANCHORED. Nothing failed, but this is NOT a trusted verdict: no trustAnchors were given');
    expect(verdict).toContain('Next: call agledger_verify again with trustAnchors');
    expect(verdict).not.toContain('PASS.');
  });

  // An export the API 2.0 engine wrote (the conformance corpus's valid.json),
  // carrying the signed key statement that admits its key. The in-test builder
  // above writes none, and a pinned key no statement admits is unanchored.
  const engineExport = (): Record<string, unknown> =>
    JSON.parse(readFileSync(join(HERE, 'fixtures', 'engine-export-valid.json'), 'utf8')) as Record<string, unknown>;
  const enginePin = (): string =>
    (engineExport().exportMetadata as { anchoredFrom: string }).anchoredFrom;

  it('a key note reaches the verdict text: an honest rotation off a key distrusted after it passes', async () => {
    const fx = join(HERE, 'fixtures', 'distrusted-rotation');
    const { pin, distrust } = JSON.parse(readFileSync(join(fx, 'meta.json'), 'utf8')) as { pin: string; distrust: string };
    const result = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: {
        export: readFileSync(join(fx, 'export.json'), 'utf8'),
        publicKeys: readFileSync(join(fx, 'keys.json'), 'utf8'),
        trustAnchors: [pin],
        distrustedKeys: [distrust],
      },
    })) as CallToolResult;
    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { verdict: string }).verdict).toBe('trusted');
    expect(verdictOf(result)).toMatch(/Key note: \([0-9a-f]{16}\) a succession by [0-9a-f]{16}, which distrustedKeys distrusts/);
  });

  describe('an export after a dated distrust entry', () => {
    // A live API 2.0.0 export of a record its first key K signed, taken after
    // the Server retired K with force from its successor F and restarted with
    // VAULT_DISTRUSTED_KEYS=sha256:<K>@<instant>: signingKeyWindows lists K
    // retired at that instant, with distrustedFrom. The tool's own argument is
    // distrustedKeys, so the finding names it as verify-core words it.
    const exported = () => readFileSync(join(HERE, 'fixtures', 'live-2.0.0', 'export-dated-distrust.json'), 'utf8');
    const F = 'sha256:78e7bba47a2dccdb1dbf4f2dc81dc58a5c58735abe480de49d05081d3452aa3a';
    const K = 'sha256:b649db0ec7c5c0fd921c2cb4d40466d91f4d98252dad2f7c0243851167b2d09e';
    const FROM = '2026-10-05T23:03:51.537314Z';
    type Content = { verdict: string; brokenAt?: { position: number; code: string; detail: string }; keyTrust: { findings: Array<{ detail: string }>; notes: Array<{ detail: string }> } };
    const verify = async (distrustedKeys?: string[]) =>
      (await harness.client.callTool({
        name: 'agledger_verify',
        arguments: { export: exported(), trustAnchors: [F], ...(distrustedKeys ? { distrustedKeys } : {}) },
      })) as CallToolResult;

    it('pinned on F alone fails CHAIN_KEY_WINDOW_DRIFT naming the distrustedKeys entry the Server applies', async () => {
      const result = await verify();
      expect(result.isError).toBe(true);
      assertContentMirrorsStructured(result);
      const content = result.structuredContent as Content;
      expect(content).toMatchObject({ verdict: 'failed', brokenAt: { position: 0, code: 'CHAIN_KEY_WINDOW_DRIFT' } });
      const advice = `this walk was given no distrust entry for it. If the operator confirms it, give distrustedKeys ${K}@${FROM}.`;
      expect(content.brokenAt!.detail).toContain(advice);
      expect(content.keyTrust.findings[0]!.detail).toContain(advice);
      expect(verdictOf(result)).toContain(`Verdict: FAIL at position 0: CHAIN_KEY_WINDOW_DRIFT. retiredAt 2026-10-05T23:03:51.537Z is listed as the Server's distrust cutoff`);
      expect(verdictOf(result)).not.toContain('--distrusted-key');
    });

    it('with K at the listed instant passes; at a later instant fails saying the entries disagree; at an earlier one passes with a note', async () => {
      const same = await verify([`${K}@${FROM}`]);
      expect(same.isError).toBeFalsy();
      expect(same.structuredContent).toMatchObject({ verdict: 'trusted', keyTrust: { findings: [], notes: [] } });

      const later = await verify([`${K}@2026-10-05T23:04:00Z`]);
      expect(later.isError).toBe(true);
      expect((later.structuredContent as Content).brokenAt!.detail).toContain(
        `the distrust entry given for it (from 2026-10-05T23:04:00.000000Z) and the one the listing says the Server applies (VAULT_DISTRUSTED_KEYS, from ${FROM}) disagree.`,
      );

      const earlier = await verify([`${K}@2026-10-05T23:03:50Z`]);
      expect(earlier.isError).toBeFalsy();
      expect((earlier.structuredContent as Content).verdict).toBe('trusted');
      const note = `distrustedKeys gives b649db0ec7c5c0fd the instant 2026-10-05T23:03:50.000000Z, and the listing says the Server distrusts it from ${FROM}`;
      expect((earlier.structuredContent as Content).keyTrust.notes.map((n) => n.detail.slice(0, note.length))).toEqual([note]);
      expect(verdictOf(earlier)).toContain(`Key note: (b649db0ec7c5c0fd) ${note}`);
    });
  });

  it('pinned on the Server key of an engine export, the walk runs and the verdict is PASS', async () => {
    const result = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: engineExport(), trustAnchors: [enginePin()] },
    })) as CallToolResult;

    expect(result.isError).toBeFalsy();
    assertContentMirrorsStructured(result);
    const content = result.structuredContent as { valid: boolean; keyTrust: { status: string; anchoredKeyIds: string[] } };
    expect(content.valid).toBe(true);
    expect(content.keyTrust.status).toBe('walked');
    expect(content.keyTrust.anchoredKeyIds).toHaveLength(1);
    expect((result.structuredContent as { verdict: string }).verdict).toBe('trusted');
    expect(verdictOf(result)).toBe(
      `Verdict: PASS. Nothing failed, and every signature was checked under a key the signed key statements link to a trust anchor you gave (${enginePin()}). 3/3 entries verified.\n` +
        'Entry count: 3, as the export states, unsigned; it names no checkpoint for this record yet, so a chain cut from the end with the count edited would pass. Hold it to a count you took out of band with expectedEntryCount.',
    );
  });

  it('the same engine export without trustAnchors is UNANCHORED and names the key the export claims', async () => {
    const result = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: engineExport() },
    })) as CallToolResult;
    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { verdict: string }).verdict).toBe('unanchored');
    const verdict = verdictOf(result);
    expect(verdict).toContain('Verdict: VERIFIED, NOT ANCHORED.');
    expect(verdict).toContain(`The export names its Server's key as ${enginePin()}; that is the export's own claim and is not an anchor.`);
  });

  it('a signing key with no signed key statement is unanchored even when it is the pin', async () => {
    const kp = makeTestKeypair();
    const result = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: makeTestExport(kp), trustAnchors: [pinOf(kp)] },
    })) as CallToolResult;
    // Nothing links the key to the pin, and nothing fails without it: not
    // anchored, which is neither a pass nor a tampered export.
    expect(result.structuredContent).toMatchObject({ verdict: 'unanchored', valid: false });
    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { brokenAt: { code: string } }).brokenAt.code).toBe('CHAIN_SIGNING_KEY_UNANCHORED');
    expect(verdictOf(result)).toContain('Verdict: NOT ANCHORED.');
    expect(verdictOf(result)).not.toContain('PASS');
  });

  it('pinned on a key nothing links to, a tampered export still FAILS', async () => {
    const result = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: makeBrokenChain(), trustAnchors: [`sha256:${'ab'.repeat(32)}`] },
    })) as CallToolResult;
    expect(result.isError).toBe(true);
    expect((result.structuredContent as { verdict: string }).verdict).toBe('failed');
  });

  it('expectedEntryCount fails an export cut from the end with its counts deleted, which otherwise verifies', async () => {
    const exp = makeTestExport();
    (exp.entries as unknown[]).pop();
    delete (exp.exportMetadata as Record<string, unknown>).totalEntries;
    const plain = (await harness.client.callTool({ name: 'agledger_verify', arguments: { export: exp } })) as CallToolResult;
    expect(plain.isError).toBeFalsy();
    const held = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: exp, expectedEntryCount: 3 },
    })) as CallToolResult;
    expect(held.isError).toBe(true);
    expect(held.structuredContent).toMatchObject({
      brokenAt: { code: 'CHAIN_POSITION_GAP' },
      optionalChecks: { entry_count: 'applied' },
    });
    const bad = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: exp, expectedEntryCount: -1 },
    })) as CallToolResult;
    expect(bad.isError).toBe(true);
  });

  it('accepts allowAfterRetirement', async () => {
    const result = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: makeTestExport(), allowAfterRetirement: true },
    })) as CallToolResult;
    expect(result.isError).toBeFalsy();
  });

  it('pinned on a key nothing links to, an untampered export is NOT ANCHORED and says to check the pin', async () => {
    const result = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: makeTestExport(), trustAnchors: [`sha256:${'ab'.repeat(32)}`] },
    })) as CallToolResult;

    expect(result.isError).toBeFalsy();
    const content = result.structuredContent as { brokenAt: { position: number; code: string } };
    expect(content.brokenAt).toMatchObject({ position: 1, code: 'CHAIN_SIGNING_KEY_UNANCHORED' });
    const verdict = verdictOf(result);
    expect(verdict).toContain('Verdict: NOT ANCHORED. The trustAnchors (sha256:');
    expect((result.structuredContent as { verdict: string }).verdict).toBe('unanchored');
    expect(verdict).toContain('Next: check with the operator');
    expect(verdict).not.toContain('PASS');
    expect(verdict).not.toContain('linked by signed key statements to your trust anchor');
  });

  it('a failing chain never narrates a pass, whatever checks were applied', async () => {
    const tampered = engineExport();
    const entry = (tampered.entries as Array<{ integrity: { coseSign1: string } }>)[1]!;
    const raw = Buffer.from(entry.integrity.coseSign1, 'base64');
    raw[10] = raw[10]! ^ 0x01;
    entry.integrity.coseSign1 = raw.toString('base64');
    const result = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: tampered, trustAnchors: [enginePin()] },
    })) as CallToolResult;
    expect(result.isError).toBe(true);
    const verdict = verdictOf(result);
    expect(verdict).toMatch(/^Verdict: FAIL at position \d+: /);
    expect(verdict).not.toContain('PASS');
    expect(verdict).not.toContain('NOT ANCHORED');
  });

  it('an unsigned history is narrated as chain-linked only', async () => {
    const exp = makeTestExport();
    for (const e of exp.entries as Array<{ integrity: Record<string, unknown> }>) e.integrity.signingKeyId = null;
    const meta = exp.exportMetadata as Record<string, unknown>;
    meta.signingPublicKeys = {};
    meta.signingPublicKey = null;
    const result = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: exp },
    })) as CallToolResult;
    expect((result.structuredContent as { signatureCoverage: { skipped: number } }).signatureCoverage.skipped).toBe(3);
    expect(verdictOf(result)).toContain('3 of 3 entries carry no signature, so they are covered by the hash chain only.');
    // When the entries were written is not something the export can tell.
    expect(verdictOf(result)).not.toContain('registered its first key');
  });

  describe('the history seal', () => {
    // An Ed25519 key signs every entry; an ML-DSA-65 key succeeds it. In
    // sealed.json the ML-DSA key retired the Ed25519 key and wrote the seal;
    // in unsealed.json the Ed25519 key is not retired yet.
    const fixture = (n: string) =>
      JSON.parse(readFileSync(join(HERE, 'fixtures', 'history-seal', n), 'utf8')) as { trustAnchor: string; export: Record<string, unknown> };
    const call = async (n: string) => {
      const fx = fixture(n);
      return (await harness.client.callTool({ name: 'agledger_verify', arguments: { export: fx.export, trustAnchors: [fx.trustAnchor] } })) as CallToolResult;
    };

    it('a sealed export reads PASS and counts the entries the seal covers', async () => {
      const result = await call('sealed.json');
      assertContentMirrorsStructured(result);
      const content = result.structuredContent as { verdict: string; historySeal: unknown; optionalChecks: Record<string, string> };
      expect(content.verdict).toBe('trusted');
      expect(content.historySeal).toEqual({ sealed: 3, unsealed: 0, unsealedKeys: [] });
      expect(content.optionalChecks['history_seal']).toBe('applied');
      expect(verdictOf(result)).toContain("3 of 3 entries are signed by an Ed25519, ES256 or ES384 key and sit at or below the record chain's tip in the history seal");
    });

    it('an unsealed key reads VERIFIED, NOT ANCHORED, names the key and the next call, and never PASS', async () => {
      const result = await call('unsealed.json');
      expect(result.isError).toBeFalsy();
      const content = result.structuredContent as { verdict: string; historySeal: { unsealed: number; unsealedKeys: Array<{ keyId: string }> } };
      expect(content.verdict).toBe('unanchored');
      expect(content.historySeal.unsealed).toBe(3);
      const keyId = content.historySeal.unsealedKeys[0]!.keyId;
      const verdict = verdictOf(result);
      expect(verdict).toMatch(/^Verdict: VERIFIED, NOT ANCHORED\. Nothing failed, but this is NOT a trusted verdict: the trustAnchors \(sha256:[0-9a-f]{64}\) reach an ML-DSA key, and 3 of 3 entries/);
      expect(verdict).toContain(`Unsealed key ${keyId}: `);
      expect(verdict).toContain(`Next: retire key ${keyId} on the Server`);
      expect(verdict).toContain('call agledger_verify on the new export');
      expect(verdict).not.toContain('PASS');
      expect(verdict).not.toContain('no trustAnchors were given');
    });
  });

  describe('signatures this build cannot compute', () => {
    const call = async (exportData: unknown) =>
      (await harness.client.callTool({ name: 'agledger_verify', arguments: { export: exportData } })) as CallToolResult;

    it('an ES512 export reads FAIL with isError, and never says nothing was found wrong', async () => {
      const result = await call(makeTestExport(makeTestKeypair('vault-key-1', 'ES512')));
      expect(result.isError).toBe(true);
      assertContentMirrorsStructured(result);
      const content = result.structuredContent as { verdict: string; valid: boolean; uncomputable: unknown };
      expect(content.verdict).toBe('failed');
      expect(content.uncomputable).toEqual({ count: 3, algorithms: [{ algorithm: 'ES512', cause: 'build' }], consequences: [] });
      const summary = verdictOf(result);
      expect(summary).toMatch(/^Verdict: FAIL at position 1: CHAIN_UNSUPPORTED_ALGORITHM/);
      expect(summary).not.toContain('Nothing was found wrong');
      expect(summary).not.toContain('Beside that');
    });

    for (const type of ['x25519', 'rsa'] as const) {
      it(`an altered export whose key is swapped for a ${type} key reads FAIL, unpinned`, async () => {
        const exp = makeTestExport();
        const last = (exp.entries as Array<{ integrity: { coseSign1: string; payloadHash: string } }>).at(-1)!;
        const raw = Buffer.from(last.integrity.coseSign1, 'base64');
        raw[raw.length - 1] = raw.at(-1)! ^ 0x01;
        last.integrity.coseSign1 = raw.toString('base64');
        last.integrity.payloadHash = hash('sha256', raw, 'hex');
        const swapped = (type === 'rsa' ? generateKeyPairSync('rsa', { modulusLength: 2048 }) : generateKeyPairSync('x25519'))
          .publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
        const meta = exp.exportMetadata as Record<string, unknown>;
        meta.signingPublicKey = swapped;
        meta.signingPublicKeys = { 'vault-key-1': swapped };
        const result = await call(exp);
        expect(result.isError).toBe(true);
        const content = result.structuredContent as { verdict: string; entries: Array<{ valid: boolean; code?: string }> };
        expect(content.entries.filter((e) => !e.valid).every((e) => e.code === 'CHAIN_UNSUPPORTED_ALGORITHM')).toBe(true);
        expect(content.verdict).toBe('failed');
        expect(verdictOf(result)).not.toContain('COULD NOT VERIFY');
      });
    }

    it('with an entry altered beside them, reads FAIL with isError', async () => {
      const exp = makeTestExport(makeTestKeypair('vault-key-1', 'ES512'));
      ((exp.entries as Array<{ integrity: { payloadHash: string } }>)[1]!).integrity.payloadHash = 'cc'.repeat(32);
      const result = await call(exp);
      expect(result.isError).toBe(true);
      expect((result.structuredContent as { verdict: string }).verdict).toBe('failed');
      expect(verdictOf(result)).toMatch(/^Verdict: FAIL at position 2: CHAIN_HASH_MISMATCH/);
      expect(verdictOf(result)).toContain('Beside that, 1 signature check under ES512 could not be computed by this verifier build (CHAIN_UNSUPPORTED_ALGORITHM): not checked here, so neither verified nor refuted.');
    });
  });

  describe('a pin held since before the Server moved to ML-DSA', () => {
    // See fixtures/stale-pin/README.md: entries under an Ed25519 key that
    // handed over to an ML-DSA key, which retired it with a history seal.
    const exp = () => JSON.parse(readFileSync(join(HERE, 'fixtures', 'stale-pin', 'export.json'), 'utf8')) as { entries: Array<{ integrity: { payloadHash: string } }> };
    const OLD_PIN = 'sha256:394997957ddc73c9033bfce621529ae39497ee1759abc7a9ecf72557d9ed8226';
    const NEW_PIN = 'sha256:4b108c8c25b73d7dcb0c1ac03210f74c61add45be1398ee6323dec1f5b025727';
    const call = async (exportData: unknown, trustAnchors: string[]) =>
      (await harness.client.callTool({ name: 'agledger_verify', arguments: { export: exportData, trustAnchors } })) as CallToolResult;

    it('reads NOT ANCHORED with the sentence, names the key in keyTrust.successorPins, and says to confirm the pin with the operator', async () => {
      const result = await call(exp(), [OLD_PIN]);
      expect(result.isError).toBeFalsy();
      const content = result.structuredContent as { verdict: string; valid: boolean; keyTrust: { successorPins: string[] } };
      expect(content.verdict).toBe('unanchored');
      expect(content.valid).toBe(false);
      expect(content.keyTrust.successorPins).toEqual([NEW_PIN]);
      const summary = verdictOf(result);
      expect(summary.startsWith(`Verdict: NOT ANCHORED. ${pinPredatesDetail([NEW_PIN])}`)).toBe(true);
      expect(summary).toContain('From the old pin: KEY_CLOSURE_INVALID (394997957ddc73c9): ');
      expect(summary).toContain("Next: confirm the Server's current pin with its operator");
      expect(summary).toContain('Then call agledger_verify again with trustAnchors set to the pin the operator confirms.');
      expect(summary).toContain("confirm it is the Server's pin with its operator before pinning it");
      // The core's sentence is the only place either word appears, and it says the opposite.
      const own = summary.replace(pinPredatesDetail([NEW_PIN]), '');
      expect(own).not.toMatch(/fail|tamper/i);
      expect(summary).not.toContain('FAIL');
    });

    it('with the current pin beside it the export reads PASS', async () => {
      const result = await call(exp(), [OLD_PIN, NEW_PIN]);
      expect((result.structuredContent as { verdict: string }).verdict).toBe('trusted');
      expect(verdictOf(result)).toMatch(/^Verdict: PASS\./);
    });

    it('an altered entry under the old pin still reads FAIL', async () => {
      const altered = exp();
      altered.entries[1]!.integrity.payloadHash = 'cc'.repeat(32);
      const result = await call(altered, [OLD_PIN]);
      expect(result.isError).toBe(true);
      expect((result.structuredContent as { verdict: string }).verdict).toBe('failed');
      expect(verdictOf(result)).toMatch(/^Verdict: FAIL at position 2: CHAIN_HASH_MISMATCH/);
    });
  });

  it('an unsigned history pinned on any key is unanchored (no_anchored_signature), never a pass', async () => {
    const exp = makeTestExport();
    for (const e of exp.entries as Array<{ integrity: Record<string, unknown> }>) e.integrity.signingKeyId = null;
    const meta = exp.exportMetadata as Record<string, unknown>;
    meta.signingPublicKeys = {};
    meta.signingPublicKey = null;
    const result = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: exp, trustAnchors: [`sha256:${'ab'.repeat(32)}`] },
    })) as CallToolResult;
    expect(result.isError).toBeFalsy();
    assertContentMirrorsStructured(result);
    const content = result.structuredContent as { valid: boolean; verdict: string; keyTrust: { status: string } };
    expect(content).toMatchObject({ valid: true, verdict: 'unanchored', keyTrust: { status: 'no_anchored_signature' } });
    const verdict = verdictOf(result);
    expect(verdict).toMatch(/^Verdict: VERIFIED, NOT ANCHORED\. Nothing failed, but this is NOT a trusted verdict: the trustAnchors/);
    expect(verdict).toContain('no signature here verified under a key they anchor');
    expect(verdict).not.toContain('PASS');
    expect(verdict).not.toContain('link to a trust anchor you gave');
  });

  it('refuses a pinned key distrusted with no instant as INVALID_ARGUMENT, as the Server refuses to start with it', async () => {
    const result = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: engineExport(), trustAnchors: [enginePin()], distrustedKeys: [enginePin()] },
    })) as CallToolResult;
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/is a trust anchor and a distrusted key with no instant,/) });
  });

  it('takes a pin beside a dated distrust entry for the same key, and an export accounts for nothing', async () => {
    const after = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: engineExport(), trustAnchors: [enginePin()], distrustedKeys: [`${enginePin()}@2099-01-01T00:00:00Z`] },
    })) as CallToolResult;
    expect(after.isError).toBeFalsy();
    expect(after.structuredContent).toMatchObject({ verdict: 'trusted', keyTrust: { accounted: [] } });
    const before = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: engineExport(), trustAnchors: [enginePin()], distrustedKeys: [`${enginePin()}@2000-01-01T00:00:00Z`] },
    })) as CallToolResult;
    expect(before.structuredContent).toMatchObject({ verdict: 'failed', brokenAt: { code: 'CHAIN_KEY_EXPIRED' } });
  });

  it('refuses a supplied key window that is not RFC 3339 as INVALID_ARGUMENT', async () => {
    const exp = engineExport() as { exportMetadata: { signingPublicKeys: Record<string, string> } };
    const [keyId, publicKey] = Object.entries(exp.exportMetadata.signingPublicKeys)[0]!;
    const result = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: exp, publicKeys: JSON.stringify([{ keyId, publicKey, activatedAt: 'yesterday' }]) },
    })) as CallToolResult;
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/not an RFC 3339 instant/) });
  });

  it('refuses distrustedKeys without trustAnchors, and a malformed anchor, as INVALID_ARGUMENT', async () => {
    const kp = makeTestKeypair();
    const alone = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: makeTestExport(kp), distrustedKeys: [pinOf(kp)] },
    })) as CallToolResult;
    expect(alone.isError).toBe(true);
    expect((alone.structuredContent as { code: string }).code).toBe('INVALID_ARGUMENT');
    expect((alone.structuredContent as { message: string }).message).toContain('needs trustAnchors');

    const bad = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: makeTestExport(kp), trustAnchors: ['15d63684'] },
    })) as CallToolResult;
    expect(bad.isError).toBe(true);
    expect((bad.structuredContent as { code: string }).code).toBe('INVALID_ARGUMENT');
    expect((bad.structuredContent as { message: string }).message).toContain('15d63684');
  });

  it('rejects malformed export input', async () => {
    const result = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: { notAnExport: true } },
    })) as CallToolResult;

    expect(result.isError).toBe(true);
    assertContentMirrorsStructured(result);
    const content = result.structuredContent as Record<string, unknown>;
    expect(content.code).toBe('INVALID_EXPORT');
    expect(content.suggestion).toContain('audit-export');
  });
});

describe('content[] mirror: every tool path returns non-empty content[]', () => {
  it('agledger_discover success: content[] non-empty and parses to structuredContent', async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ status: 'ok' }, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({ agentId: 'a' }, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', mockFetch);

    const result = (await harness.client.callTool({
      name: 'agledger_discover',
      arguments: {},
    })) as CallToolResult;
    assertContentMirrorsStructured(result);
  });

  it('agledger_api success: content[] non-empty and parses to structuredContent', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        Response.json({ data: [], nextSteps: [] }, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );

    const result = (await harness.client.callTool({
      name: 'agledger_api',
      arguments: { method: 'GET', path: '/v1/records' },
    })) as CallToolResult;
    assertContentMirrorsStructured(result);
  });

  it('agledger_api error: content[] mirrors the full API error body (not just detail)', async () => {
    const errorBody = {
      detail: 'Forbidden',
      code: 'FORBIDDEN',
      missingScopes: ['records:write'],
      docUrl: 'https://www.agledger.ai/docs/errors/FORBIDDEN',
      suggestion: 'Add records:write to your API key.',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        Response.json(errorBody, {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );

    const result = (await harness.client.callTool({
      name: 'agledger_api',
      arguments: { method: 'POST', path: '/v1/records', params: {} },
    })) as CallToolResult;

    assertContentMirrorsStructured(result);
    // The full structured error must be present in content[], not just a
    // short "Error: Forbidden" stripped of docUrl/suggestion/missingScopes.
    const text = (result.content![0] as { text: string }).text;
    expect(text).toContain('missingScopes');
    expect(text).toContain('records:write');
    expect(text).toContain('docUrl');
  });

  it('agledger_verify: content[] non-empty for both success and failure', async () => {
    const ok = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: makeTestExport() },
    })) as CallToolResult;
    assertContentMirrorsStructured(ok);

    const bad = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: makeTamperedPayload() },
    })) as CallToolResult;
    assertContentMirrorsStructured(bad);
  });
});

describe('Gemini-shape: free-form object fields accept stringified JSON', () => {
  // Gemini's function-call grammar rejects `additionalProperties` and
  // properties-less OBJECT. The fix declares the three free-form fields as
  // `string` on the wire, parsed server-side. These tests pin both shapes.

  it('inputSchema for free-form fields publishes type:string (Gemini-clean)', () => {
    const apiTool = tools.find((t) => t.name === 'agledger_api')!;
    const apiParams = (apiTool.inputSchema as Record<string, unknown>).properties as Record<string, { type?: string; additionalProperties?: unknown }>;
    expect(apiParams.params.type).toBe('string');
    expect(apiParams.params.additionalProperties).toBeUndefined();

    const verifyTool = tools.find((t) => t.name === 'agledger_verify')!;
    const verifyProps = (verifyTool.inputSchema as Record<string, unknown>).properties as Record<string, { type?: string; additionalProperties?: unknown }>;
    expect(verifyProps.export.type).toBe('string');
    expect(verifyProps.export.additionalProperties).toBeUndefined();
    expect(verifyProps.publicKeys.type).toBe('string');
    expect(verifyProps.publicKeys.additionalProperties).toBeUndefined();
  });

  it('agledger_api: accepts stringified-JSON params and forwards as POST body', async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce(
      Response.json({ id: 'r-1' }, {
        status: 201,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', mockFetch);

    const result = await harness.client.callTool({
      name: 'agledger_api',
      arguments: {
        method: 'POST',
        path: '/v1/records',
        params: '{"type":"notarize-generic-v1","platform":"gemini-test"}',
      },
    });

    expect(result.isError).toBeFalsy();
    const [, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(options.body as string)).toEqual({
      type: 'notarize-generic-v1',
      platform: 'gemini-test',
    });
  });

  it('agledger_api: accepts stringified-JSON params and forwards as GET query', async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce(
      Response.json({ data: [] }, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', mockFetch);

    await harness.client.callTool({
      name: 'agledger_api',
      arguments: {
        method: 'GET',
        path: '/v1/records',
        params: '{"status":"ACTIVE","limit":5}',
      },
    });

    const url = new URL(mockFetch.mock.calls[0][0] as string);
    expect(url.searchParams.get('status')).toBe('ACTIVE');
    expect(url.searchParams.get('limit')).toBe('5');
  });

  it('agledger_api: returns INVALID_JSON for unparseable params', async () => {
    const result = await harness.client.callTool({
      name: 'agledger_api',
      arguments: {
        method: 'POST',
        path: '/v1/records',
        params: '{not valid json',
      },
    });

    expect(result.isError).toBe(true);
    const content = result.structuredContent as Record<string, unknown>;
    expect(content.code).toBe('INVALID_JSON');
    expect(content.suggestion).toContain('JSON-encoded string');
  });

  it('agledger_api: returns INVALID_JSON when params decodes to a non-object', async () => {
    const result = await harness.client.callTool({
      name: 'agledger_api',
      arguments: { method: 'POST', path: '/v1/records', params: '"just a string"' },
    });

    expect(result.isError).toBe(true);
    const content = result.structuredContent as Record<string, unknown>;
    expect(content.code).toBe('INVALID_JSON');
    expect(content.suggestion).toContain('JSON object');
  });

  it('agledger_verify: accepts stringified-JSON export', async () => {
    const result = (await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: JSON.stringify(makeTestExport()) },
    })) as CallToolResult;

    expect(result.isError).toBeFalsy();
    const content = result.structuredContent as Record<string, unknown>;
    expect(content.valid).toBe(true);
    expect(content.verifiedEntries).toBe(3);
  });

  it('agledger_verify: accepts stringified-JSON publicKeys override', async () => {
    const kp = makeTestKeypair();
    const exp = makeTestExport(kp);
    (exp.exportMetadata as Record<string, unknown>).signingPublicKeys = undefined;
    (exp.exportMetadata as Record<string, unknown>).signingPublicKey = null;
    const result = await harness.client.callTool({
      name: 'agledger_verify',
      arguments: {
        export: JSON.stringify(exp),
        publicKeys: JSON.stringify({ [kp.keyId]: kp.publicKeyBase64 }),
      },
    });

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as Record<string, unknown>).valid).toBe(true);
  });

  it('agledger_verify: returns INVALID_JSON for malformed export string', async () => {
    const result = await harness.client.callTool({
      name: 'agledger_verify',
      arguments: { export: '{not valid json' },
    });

    expect(result.isError).toBe(true);
    const content = result.structuredContent as Record<string, unknown>;
    expect(content.code).toBe('INVALID_JSON');
  });
});

describe('serverInfo.version parity with package.json', () => {
  it('SERVER_VERSION matches package.json version', async () => {
    const { SERVER_VERSION } = await import('../src/server.js');
    const pkg = JSON.parse(
      readFileSync(join(HERE, '..', 'package.json'), 'utf8'),
    ) as { version: string };
    expect(SERVER_VERSION).toBe(pkg.version);
  });
});

// ---------------------------------------------------------------------------
// No placeholder host (same class as the CLI and SDK fixes)
// ---------------------------------------------------------------------------
describe('apiUrl is required', () => {
  it('refuses to start without an API URL', async () => {
    const { AgledgerMcpServer } = await import('../src/server.js');
    expect(() => new AgledgerMcpServer({ apiKey: 'k' } as never)).toThrow(/No API URL configured/);
  });

  it('never falls back to a placeholder host', async () => {
    const { AgledgerMcpServer } = await import('../src/server.js');
    let message = '';
    try {
      new AgledgerMcpServer({ apiKey: 'k' } as never);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).not.toContain('agledger.example.com');
  });
});

describe('agledger_verify: a Server that moved from Ed25519 to ES384, on a host that computes both', () => {
  const DIR = join(HERE, 'fixtures', 'es384-successor');
  const PINS = JSON.parse(readFileSync(join(DIR, 'pins.json'), 'utf8')) as Record<string, { ed25519: string; es384: string }>;
  it('reads PASS under each pin', async () => {
    for (const [name, pins] of Object.entries(PINS)) {
      for (const trustAnchors of [[pins.ed25519], [pins.es384], [pins.ed25519, pins.es384]]) {
        const result = (await harness.client.callTool({ name: 'agledger_verify', arguments: { export: JSON.parse(readFileSync(join(DIR, name), 'utf8')), trustAnchors } })) as CallToolResult;
        expect((result.structuredContent as { verdict: string }).verdict).toBe('trusted');
      }
    }
  });
});
