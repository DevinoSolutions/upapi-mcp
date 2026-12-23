import { describe, expect, it, vi } from 'vitest';
import { OPERATIONS } from '@upapi/sdk';
import { CALL_OP_TOOL_NAME, SEARCH_OPS_TOOL_NAME } from '../facade.js';
import { handleUpapiMcpRequest, type Caller, type McpHttpOptions } from '../http.js';

/**
 * `onToolCallOutsideCaller`: every `tools/call` the host's operation `caller`
 * never sees — a catalog search, an account tool, a scope refusal — is reported
 * once, so the host's funnel can tell "searched and stopped" from "called
 * nothing". Operations that DO reach `caller` are not reported here (the host
 * traces them there), and the hook can neither change nor fail an answer.
 */

function callTool(name: string, args: unknown, search = ''): Request {
  return new Request(`https://app.upapi.io/api/mcp${search}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
}

async function call(
  name: string,
  args: unknown,
  options: Partial<McpHttpOptions> & { caller?: Caller },
  search = '',
): Promise<{ isError?: boolean; content: Array<{ text: string }> }> {
  const caller: Caller = options.caller ?? vi.fn(async () => ({ ok: true }));
  const res = await handleUpapiMcpRequest(callTool(name, args, search), { ...options, caller });
  const body = JSON.parse(await res.text()) as {
    result: { isError?: boolean; content: Array<{ text: string }> };
  };
  return body.result;
}

describe('a catalog search', () => {
  it('is reported once as a search with the served mode, and never reaches the operation caller', async () => {
    const onToolCallOutsideCaller = vi.fn();
    const caller = vi.fn(async () => ({ ok: true }));

    const result = await call(
      SEARCH_OPS_TOOL_NAME,
      { query: 'github' },
      { caller, onToolCallOutsideCaller },
    );

    expect(result.isError).not.toBe(true);
    expect(caller).not.toHaveBeenCalled();
    expect(onToolCallOutsideCaller).toHaveBeenCalledTimes(1);
    expect(onToolCallOutsideCaller).toHaveBeenCalledWith({
      name: SEARCH_OPS_TOOL_NAME,
      kind: 'search',
      isError: false,
      mode: 'compact',
      search: expect.objectContaining({ matchedEveryTerm: true, queryTerms: 1 }),
    });
  });

  it('reports the same counts the answer carries, and never the query', async () => {
    const onToolCallOutsideCaller = vi.fn();

    const result = await call(
      SEARCH_OPS_TOOL_NAME,
      { query: 'github repository', limit: 2 },
      { onToolCallOutsideCaller },
    );

    const answer = JSON.parse(result.content[0]!.text) as { returned: number; total: number };
    expect(answer.returned).toBe(2);
    expect(answer.total).toBeGreaterThan(2);
    const reported = onToolCallOutsideCaller.mock.calls[0]![0] as { search: unknown };
    expect(reported.search).toEqual({
      returned: answer.returned,
      total: answer.total,
      matchedEveryTerm: true,
      queryTerms: 2,
      queryEmpty: false,
    });
    expect(JSON.stringify(reported)).not.toMatch(/github|repository/);
  });

  it('reports a search that found nothing as total 0', async () => {
    const onToolCallOutsideCaller = vi.fn();

    await call(SEARCH_OPS_TOOL_NAME, { query: 'zzqx vvkw' }, { onToolCallOutsideCaller });

    expect(onToolCallOutsideCaller).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'search',
        search: {
          returned: 0,
          total: 0,
          matchedEveryTerm: false,
          queryTerms: 2,
          queryEmpty: false,
        },
      }),
    );
  });

  it('reports a search with only near matches as not matching every word', async () => {
    const onToolCallOutsideCaller = vi.fn();

    await call(
      SEARCH_OPS_TOOL_NAME,
      { query: 'find restaurants near me with reviews' },
      { onToolCallOutsideCaller },
    );

    const reported = onToolCallOutsideCaller.mock.calls[0]![0] as {
      search: { total: number; matchedEveryTerm: boolean };
    };
    expect(reported.search.matchedEveryTerm).toBe(false);
    expect(reported.search.total).toBeGreaterThan(0);
  });

  it('reports an empty query as a browse: no words, every operation', async () => {
    const onToolCallOutsideCaller = vi.fn();

    await call(SEARCH_OPS_TOOL_NAME, { query: '' }, { onToolCallOutsideCaller });

    const reported = onToolCallOutsideCaller.mock.calls[0]![0] as {
      search: { total: number; matchedEveryTerm: boolean; queryTerms: number; queryEmpty: boolean };
    };
    expect(reported.search.queryEmpty).toBe(true);
    expect(reported.search.queryTerms).toBe(0);
    expect(reported.search.matchedEveryTerm).toBe(true);
    expect(reported.search.total).toBeGreaterThan(0);
  });

  it('tells a query in another script from a browse: no scorable words, but not empty', async () => {
    const onToolCallOutsideCaller = vi.fn();

    await call(SEARCH_OPS_TOOL_NAME, { query: '天气' }, { onToolCallOutsideCaller });

    const reported = onToolCallOutsideCaller.mock.calls[0]![0] as {
      search: { queryTerms: number; queryEmpty: boolean };
    };
    expect(reported.search).toMatchObject({ queryTerms: 0, queryEmpty: false });
    expect(JSON.stringify(reported)).not.toContain('天气');
  });

  it('is reported as refused when the grant cannot search', async () => {
    const onToolCallOutsideCaller = vi.fn();

    const result = await call(
      SEARCH_OPS_TOOL_NAME,
      { query: 'github' },
      { onToolCallOutsideCaller, canSearch: false },
    );

    expect(result.content[0]?.text).toMatch(/SCOPE_MISSING/);
    expect(onToolCallOutsideCaller).toHaveBeenCalledWith({
      name: SEARCH_OPS_TOOL_NAME,
      kind: 'refused',
      isError: true,
      mode: 'compact',
    });
  });
});

describe('running an operation', () => {
  it('is not reported when it reaches the caller — the host traces it there', async () => {
    const onToolCallOutsideCaller = vi.fn();
    const caller = vi.fn(async () => ({ stars: 1 }));
    const target = OPERATIONS[0]!;

    await call(
      CALL_OP_TOOL_NAME,
      { slug: target.slug, input: {} },
      { caller, onToolCallOutsideCaller },
    );

    expect(caller).toHaveBeenCalledTimes(1);
    expect(onToolCallOutsideCaller).not.toHaveBeenCalled();
  });

  it('is reported as refused through call_op when the grant cannot execute', async () => {
    const onToolCallOutsideCaller = vi.fn();
    const caller = vi.fn(async () => ({ stars: 1 }));

    const result = await call(
      CALL_OP_TOOL_NAME,
      { slug: OPERATIONS[0]!.slug, input: {} },
      { caller, onToolCallOutsideCaller, canExecute: false },
    );

    expect(result.content[0]?.text).toMatch(/SCOPE_MISSING/);
    expect(caller).not.toHaveBeenCalled();
    expect(onToolCallOutsideCaller).toHaveBeenCalledWith({
      name: CALL_OP_TOOL_NAME,
      kind: 'refused',
      isError: true,
      mode: 'compact',
    });
  });

  it('is reported as refused by its own name on the full table when the grant cannot execute', async () => {
    const onToolCallOutsideCaller = vi.fn();
    const target = OPERATIONS[0]!;

    await call(
      target.operationId,
      {},
      { onToolCallOutsideCaller, canExecute: false },
      '?tools=full',
    );

    expect(onToolCallOutsideCaller).toHaveBeenCalledWith({
      name: target.operationId,
      kind: 'refused',
      isError: true,
      mode: 'full',
    });
  });
});

describe('an account tool', () => {
  it('is reported as an account call, with its outcome', async () => {
    const onToolCallOutsideCaller = vi.fn();
    const accountCaller = vi.fn(async () => ({ plan: 'Pro' }));

    await call('billing_status', {}, { accountCaller, onToolCallOutsideCaller });

    expect(accountCaller).toHaveBeenCalledTimes(1);
    expect(onToolCallOutsideCaller).toHaveBeenCalledWith({
      name: 'billing_status',
      kind: 'account',
      isError: false,
      mode: 'compact',
    });
  });

  it('carries isError when the account tool fails', async () => {
    const onToolCallOutsideCaller = vi.fn();
    const accountCaller = vi.fn(async () => {
      throw new Error('billing down');
    });

    await call('billing_status', {}, { accountCaller, onToolCallOutsideCaller });

    expect(onToolCallOutsideCaller).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'billing_status', kind: 'account', isError: true }),
    );
  });
});

describe('the hook', () => {
  it('cannot change or fail the answer when it throws', async () => {
    const quiet = await call(SEARCH_OPS_TOOL_NAME, { query: 'github' }, {});
    const loud = await call(
      SEARCH_OPS_TOOL_NAME,
      { query: 'github' },
      {
        onToolCallOutsideCaller: () => {
          throw new Error('telemetry down');
        },
      },
    );

    expect(loud).toEqual(quiet);
  });

  it('is not called for an unknown tool — that is onUnknownTool', async () => {
    const onToolCallOutsideCaller = vi.fn();
    const onUnknownTool = vi.fn();

    await call('invoices_list', {}, { onToolCallOutsideCaller, onUnknownTool });

    expect(onUnknownTool).toHaveBeenCalledTimes(1);
    expect(onToolCallOutsideCaller).not.toHaveBeenCalled();
  });
});
