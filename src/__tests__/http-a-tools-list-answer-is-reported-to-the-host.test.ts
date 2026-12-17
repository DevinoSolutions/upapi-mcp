import { describe, expect, it, vi } from 'vitest';
import { handleUpapiMcpRequest, type Caller, type McpHttpOptions } from '../http.js';

/**
 * `onToolsListed`: every answered `tools/list` is reported with how many tools it
 * advertised and on which table, so the host's funnel can tell "got the tools and
 * called none" from "never got a list". A `tools/call` is not a list, and the hook
 * can neither change nor fail the answer.
 */

function rpc(method: string, params: unknown, search = ''): Request {
  return new Request(`https://app.upapi.io/api/mcp${search}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

async function listTools(
  options: Partial<McpHttpOptions>,
  search = '',
): Promise<Array<{ name: string }>> {
  const caller: Caller = vi.fn(async () => ({ ok: true }));
  const res = await handleUpapiMcpRequest(rpc('tools/list', {}, search), { ...options, caller });
  const body = JSON.parse(await res.text()) as { result: { tools: Array<{ name: string }> } };
  return body.result.tools;
}

describe('a tools/list answer', () => {
  it('is reported once with the advertised count and the served mode', async () => {
    const onToolsListed = vi.fn();

    const tools = await listTools({ onToolsListed });

    expect(tools.length).toBeGreaterThan(0);
    expect(onToolsListed).toHaveBeenCalledTimes(1);
    expect(onToolsListed).toHaveBeenCalledWith({ count: tools.length, mode: 'compact' });
  });

  it('reports the table the URL asked for', async () => {
    const onToolsListed = vi.fn();

    const tools = await listTools({ onToolsListed }, '?tools=directory');

    expect(onToolsListed).toHaveBeenCalledWith({ count: tools.length, mode: 'directory' });
  });

  it('still answers the full list when the hook throws', async () => {
    const quiet = await listTools({});
    const tools = await listTools({
      onToolsListed: () => {
        throw new Error('analytics down');
      },
    });

    expect(tools.map((tool) => tool.name)).toEqual(quiet.map((tool) => tool.name));
  });

  it('is not reported for a tools/call', async () => {
    const onToolsListed = vi.fn();
    const caller: Caller = vi.fn(async () => ({ ok: true }));

    await handleUpapiMcpRequest(
      rpc('tools/call', { name: 'search_ops', arguments: { query: 'x' } }),
      {
        caller,
        onToolsListed,
      },
    );

    expect(onToolsListed).not.toHaveBeenCalled();
  });
});
