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
    });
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
