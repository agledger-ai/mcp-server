import { describe, it, expect, afterEach, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { AgledgerMcpServer, type AgledgerMcpServerOptions } from '../src/server.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

async function connect(options: AgledgerMcpServerOptions) {
  const server = new AgledgerMcpServer(options);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '0' });
  await Promise.all([server.mcp.connect(st), client.connect(ct)]);
  return { client, close: async () => (await client.close(), await server.mcp.close()) };
}

describe('OIDC credential errors reach the tool result', () => {
  const token = (() => {
    const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    return `${enc({ alg: 'RS256' })}.${enc({ sub: 'mcp-sub' })}.c2ln`;
  })();

  it('a refused exchange is OIDC_EXCHANGE_FAILED with the Server status, body and recoveryHint, and no token', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        if (url.endsWith('/v1/auth/oidc/cert')) {
          const sent = JSON.parse(String(init.body)).oidcToken as string;
          return Response.json(
            { detail: `Untrusted issuer for ${sent}`, recoveryHint: 'Register the issuer first.' },
            { status: 401, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }),
    );
    const { client, close } = await connect({ apiUrl: 'https://api.test.example', oidc: { getOidcToken: () => token } });
    try {
      const result = (await client.callTool({
        name: 'agledger_api',
        arguments: { method: 'GET', path: '/v1/auth/me' },
      })) as CallToolResult;
      expect(result.isError).toBe(true);
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc.code).toBe('OIDC_EXCHANGE_FAILED');
      expect(sc.status).toBe(401);
      expect(sc.suggestion).toBe('Register the issuer first.');
      expect(String(sc.message)).toMatch(/^OIDC cert exchange failed: POST \/v1\/auth\/oidc\/cert returned 401/);
      expect(JSON.stringify(result)).not.toContain(token);

      // discover still answers health, and reports the credential failure in identity.
      const discover = (await client.callTool({ name: 'agledger_discover', arguments: {} })) as CallToolResult;
      const d = discover.structuredContent as { health: unknown; identity: Record<string, unknown> };
      expect(d.health).toEqual({});
      expect(d.identity.code).toBe('OIDC_EXCHANGE_FAILED');
      expect(JSON.stringify(discover)).not.toContain(token);
      // The cert key this server signs with, for agledger_verify's agentKeys.
      const agentKey = (discover.structuredContent as { agentKey: { publicKeyJwk: Record<string, string> } }).agentKey;
      expect(Object.keys(agentKey.publicKeyJwk).sort()).toEqual(['crv', 'kty', 'x', 'y']);
      expect(agentKey.publicKeyJwk).toMatchObject({ kty: 'EC', crv: 'P-384' });
      expect(agentKey.publicKeyJwk.x).toMatch(/^[A-Za-z0-9_-]{64}$/);
      expect(agentKey.publicKeyJwk.y).toMatch(/^[A-Za-z0-9_-]{64}$/);
    } finally {
      await close();
    }
  });

  it('an asserted agent the token does not bind is a 403 CERT_AGENT_BINDING_MISMATCH whose recoveryHint reaches the tool result', async () => {
    const recoveryHint =
      'Bind the agent to this identity, then retry with agentId omitted (or equal to that agent). ' +
      'PATCH /v1/agents/agent-2 with { "oidcIss": "https://idp.example", "oidcSub": "<the sub in your token>" }';
    let sentAgentId: unknown;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        if (url.endsWith('/v1/auth/oidc/cert')) {
          sentAgentId = (JSON.parse(String(init.body)) as { agentId?: unknown }).agentId;
          return Response.json(
            {
              type: '/problems/forbidden',
              title: 'Forbidden',
              status: 403,
              detail: 'The body names agent agent-2, but this token binds to no agent.',
              error: 'CERT_AGENT_BINDING_MISMATCH',
              recoveryHint,
              retryable: false,
            },
            { status: 403, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }),
    );
    const { client, close } = await connect({
      apiUrl: 'https://api.test.example',
      oidc: { getOidcToken: () => token, agentId: 'agent-2' },
    });
    try {
      const result = (await client.callTool({
        name: 'agledger_api',
        arguments: { method: 'GET', path: '/v1/auth/me' },
      })) as CallToolResult;
      expect(sentAgentId).toBe('agent-2');
      expect(result.isError).toBe(true);
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc.code).toBe('OIDC_EXCHANGE_FAILED');
      expect(sc.status).toBe(403);
      expect(sc.suggestion).toBe(recoveryHint);
      expect(String(sc.message)).toContain('this token binds to no agent');
      expect((sc.response as Record<string, unknown>).error).toBe('CERT_AGENT_BINDING_MISMATCH');
      expect(JSON.stringify(result.content)).toContain('CERT_AGENT_BINDING_MISMATCH');
    } finally {
      await close();
    }
  });

  it('a broken token source is OIDC_TOKEN_SOURCE_FAILED', async () => {
    vi.stubGlobal('fetch', vi.fn());
    const { client, close } = await connect({
      apiUrl: 'https://api.test.example',
      oidc: {
        getOidcToken: () => 'garbage',
        origin: 'AGLEDGER_OIDC_TOKEN_FILE',
      },
    });
    try {
      const result = (await client.callTool({
        name: 'agledger_api',
        arguments: { method: 'GET', path: '/v1/auth/me' },
      })) as CallToolResult;
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc.code).toBe('OIDC_TOKEN_SOURCE_FAILED');
      expect(String(sc.message)).toMatch(/^AGLEDGER_OIDC_TOKEN_FILE: /);
      expect(String(sc.message)).not.toContain('garbage');
    } finally {
      await close();
    }
  });

  it('requires exactly one credential', () => {
    expect(() => new AgledgerMcpServer({ apiUrl: 'https://x.example' })).toThrow(/exactly one credential/);
    expect(
      () => new AgledgerMcpServer({ apiUrl: 'https://x.example', apiKey: 'k', oidc: { getOidcToken: () => token } }),
    ).toThrow(/exactly one credential/);
  });
});
