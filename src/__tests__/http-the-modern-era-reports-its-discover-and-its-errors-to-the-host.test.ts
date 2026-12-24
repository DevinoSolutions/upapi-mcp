import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Client as ModernClient,
  StreamableHTTPClientTransport as ModernTransport,
} from '@modelcontextprotocol/client';
import { handleUpapiMcpRequest, type Caller, type McpHttpOptions } from '../http.js';

/**
 * `onModernDiscover` and `onModernEraError`: the two steps of the 2026-07-28 path that left no trace.
 * A successful `server/discover` emitted nothing (the refusal that used to mark every claude.ai
 * connection went silent with the fix), and an error inside the 2.x handler was a console line only.
 * Driven with the REAL 2.x client against the real `handleUpapiMcpRequest`; the hooks are the host's
 * observers and can neither change nor fail an answer.
 */

const MODERN = '2026-07-28';
const ENDPOINT = new URL('https://app.upapi.io/api/mcp');
const caller: Caller = vi.fn(async () => ({ ok: true }));

function route(options: Partial<McpHttpOptions>): typeof fetch {
  return (input, init) => handleUpapiMcpRequest(new Request(input, init), { caller, ...options });
}

async function connect(options: Partial<McpHttpOptions>): Promise<ModernClient> {
  const client = new ModernClient(
    { name: 'claude-ai-like', version: '1.0.0' },
    { versionNegotiation: { mode: { pin: MODERN } } },
  );
  await client.connect(new ModernTransport(ENDPOINT, { fetch: route(options) }));
  return client;
}

afterEach(() => vi.restoreAllMocks());

describe('a modern-era server/discover', () => {
  it('is reported once, with the revision answered, when a 2026-07-28 client connects', async () => {
    const onModernDiscover = vi.fn();
    const client = await connect({ onModernDiscover });
    try {
      expect(onModernDiscover).toHaveBeenCalledTimes(1);
      expect(onModernDiscover).toHaveBeenCalledWith(MODERN);
      await client.listTools();
      expect(onModernDiscover).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
    }
  });

  it('still connects when the hook throws', async () => {
    const client = await connect({
      onModernDiscover: () => {
        throw new Error('analytics down');
      },
    });
    try {
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThan(0);
    } finally {
      await client.close();
    }
  });

  it('is not reported for a 2025-era initialize, nor for a refused version', async () => {
    const onModernDiscover = vi.fn();
    const answered = await handleUpapiMcpRequest(
      new Request(ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'c', version: '1' },
          },
        }),
      }),
      { caller, onModernDiscover },
    );
    expect(answered.status).toBe(200);
    const refused = await handleUpapiMcpRequest(
      new Request(ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2030-01-01',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'server/discover', params: {} }),
      }),
      { caller, onModernDiscover },
    );
    expect(refused.status).toBe(400);
    expect(onModernDiscover).not.toHaveBeenCalled();
  });
});

describe('an error the 2.x handler reports', () => {
  // A request that names 2026-07-28 without the per-request envelope is rejected by the 2.x handler
  // through its `onerror`, which is what the bridge's console line used to be the only trace of.
  const bare = { jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} };

  it('reaches the host with the error and the revision, and the console line stays', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const onModernEraError = vi.fn();
    const res = await handleUpapiMcpRequest(
      new Request(ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': MODERN,
          'mcp-method': 'tools/list',
        },
        body: JSON.stringify(bare),
      }),
      { caller, onModernEraError },
    );

    expect(res.status).toBe(400);
    expect(onModernEraError).toHaveBeenCalledTimes(1);
    const [error, version] = onModernEraError.mock.calls[0] as [Error, string];
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('modern-header-without-claim');
    expect(version).toBe(MODERN);
    expect(warn.mock.calls.some((call) => call[0] === '[upapi:mcp-modern-era-error]')).toBe(true);
  });

  it('is not reported for a served call, and a throwing hook leaves the answer alone', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const onModernEraError = vi.fn(() => {
      throw new Error('analytics down');
    });
    const client = await connect({ onModernEraError });
    try {
      await client.listTools();
    } finally {
      await client.close();
    }
    expect(onModernEraError).not.toHaveBeenCalled();

    const res = await handleUpapiMcpRequest(
      new Request(ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': MODERN,
          'mcp-method': 'tools/list',
        },
        body: JSON.stringify(bare),
      }),
      { caller, onModernEraError },
    );
    expect(res.status).toBe(400);
  });
});
