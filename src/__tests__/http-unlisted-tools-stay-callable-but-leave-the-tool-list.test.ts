import { describe, expect, it, vi } from 'vitest';
import { handleUpapiMcpRequest, type AccountCaller, type Caller } from '../http.js';
import { ALL_TIERS } from '../tiers.js';

/**
 * `unlistedTools`: the names a host leaves out of `tools/list` for one request
 * (upAPI's hosted route: the tools OpenAI's review refused, for ChatGPT). Only
 * the listing narrows; a call by name runs exactly as before.
 */

const caller: Caller = vi.fn(async () => ({ ok: true }));
const accountCaller: AccountCaller = vi.fn(async () => ({ plans: [] }));
const HELD = new Set(['list_plans', 'upgrade_plan', 'manage_subscription']);

function rpc(method: string, params: Record<string, unknown>, search = ''): Request {
  return new Request(`https://app.upapi.io/api/mcp${search}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

async function listedNames(
  unlistedTools: ReadonlySet<string> | undefined,
  search = '',
): Promise<string[]> {
  const res = await handleUpapiMcpRequest(rpc('tools/list', {}, search), {
    caller,
    accountCaller,
    tiers: ALL_TIERS,
    unlistedTools,
  });
  const body = JSON.parse(await res.text()) as { result: { tools: Array<{ name: string }> } };
  return body.result.tools.map((tool) => tool.name);
}

describe('unlistedTools', () => {
  it('leaves the named tools out of tools/list in every mode, and nothing else', async () => {
    for (const search of ['', '?tools=full', '?tools=directory', '?tools=claude']) {
      const everything = await listedNames(undefined, search);
      const narrowed = await listedNames(HELD, search);

      for (const name of HELD) expect(everything, `${search} ${name}`).toContain(name);
      expect(narrowed, search).toEqual(everything.filter((name) => !HELD.has(name)));
    }
  });

  it('still runs an unlisted tool called by name', async () => {
    const res = await handleUpapiMcpRequest(
      rpc('tools/call', { name: 'list_plans', arguments: {} }),
      { caller, accountCaller, tiers: ALL_TIERS, unlistedTools: HELD },
    );
    const body = JSON.parse(await res.text()) as { result: { isError?: boolean } };

    expect(body.result.isError).not.toBe(true);
    expect(accountCaller).toHaveBeenCalledWith('list_plans', expect.anything());
  });
});
