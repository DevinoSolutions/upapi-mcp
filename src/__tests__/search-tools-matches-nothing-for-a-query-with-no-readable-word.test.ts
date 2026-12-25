import { describe, expect, it, vi } from 'vitest';
import { createCodeModeTools, SEARCH_TOOLS_TOOL_NAME } from '../code-mode.js';
import type { Caller } from '../tools.js';

/**
 * The REAL `search_tools` tool, built by `createCodeModeTools` over the real catalog. Its
 * `execute` ignores the Mastra context, so it is called with an empty one. A query with text
 * but no a-z/0-9 word (another script, punctuation) used to match every tool; it must match
 * none, while an absent or blank query still browses everything.
 */

const noopCaller: Caller = vi.fn(async () => ({ ok: true }));

type SearchResult = { count: number; declarations: string };

async function searchTools(query?: string): Promise<SearchResult> {
  const tool = createCodeModeTools({ caller: noopCaller })[SEARCH_TOOLS_TOOL_NAME];
  if (!tool?.execute) throw new Error('search_tools was built with no execute function');
  const result = (await tool.execute(query === undefined ? {} : { query }, {} as never)) as
    | SearchResult
    | undefined;
  if (result === undefined || typeof result.count !== 'number') {
    throw new Error(`search_tools returned an unexpected result: ${JSON.stringify(result)}`);
  }
  return result;
}

describe('search_tools with a query that has no readable word', () => {
  it.each(['天气', '???', '  天气  '])('matches nothing for %j', async (query) => {
    const result = await searchTools(query);
    expect(result.count).toBe(0);
    expect(result.declarations).toBe('');
  });

  it('still lists everything for an empty or omitted query', async () => {
    const omitted = await searchTools();
    const empty = await searchTools('');
    const blank = await searchTools('   ');
    expect(omitted.count).toBeGreaterThan(0);
    expect(empty.count).toBe(omitted.count);
    expect(blank.count).toBe(omitted.count);
    expect(omitted.declarations).toContain('declare function external_');
  });

  it('still narrows a normal word to fewer tools than browsing', async () => {
    const browse = await searchTools();
    const github = await searchTools('github');
    expect(github.count).toBeGreaterThan(0);
    expect(github.count).toBeLessThan(browse.count);
  });
});
