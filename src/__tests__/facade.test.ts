import { describe, expect, it, vi } from 'vitest';
import { OPERATIONS } from '@upapi/sdk';
import { createUpapiToolSpecs, type Caller } from '../tools.js';
import {
  ALWAYS_ON_SLUGS,
  CALL_OP_TOOL_NAME,
  INTENT_WORD_TARGETS,
  SEARCH_HIGHLIGHTS,
  SEARCH_OPS_TOOL_NAME,
} from '../facade.js';
import { handleUpapiMcpRequest, resolveToolMode } from '../http.js';

/**
 * The compact facade — the surface a hosted MCP connection actually gets.
 *
 * Two properties carry the whole feature and are asserted here rather than
 * described: the table stays small enough to re-send every turn, and it can
 * reach EXACTLY what the per-op table could reach — no more (an operation a
 * host filter removed stays removed when named through `call_op`) and no less
 * (an unlisted-but-served operation is still callable).
 */

const noopCaller: Caller = vi.fn(async () => ({ ok: true }));

function rpc(body: unknown, search = ''): Request {
  return new Request(`https://app.upapi.io/api/mcp${search}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
  });
}

async function listTools(
  search = '',
  options: Partial<Parameters<typeof handleUpapiMcpRequest>[1]> = {},
): Promise<{ raw: string; tools: Array<{ name: string; annotations?: Record<string, unknown> }> }> {
  const res = await handleUpapiMcpRequest(
    rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, search),
    {
      caller: noopCaller,
      ...options,
    },
  );
  const raw = await res.text();
  const parsed = JSON.parse(raw) as { result: { tools: Array<{ name: string }> } };
  return { raw, tools: parsed.result.tools };
}

async function callTool(
  name: string,
  args: unknown,
  options: Partial<Parameters<typeof handleUpapiMcpRequest>[1]> = {},
): Promise<{ isError?: boolean; content: Array<{ text: string }> }> {
  const res = await handleUpapiMcpRequest(
    rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }),
    { caller: noopCaller, ...options },
  );
  const parsed = JSON.parse(await res.text()) as {
    result: { isError?: boolean; content: Array<{ text: string }> };
  };
  return parsed.result;
}

describe('the default table is compact', () => {
  it('serves the two meta-tools plus the always-on operations, not the catalog', async () => {
    const { tools } = await listTools();
    const names = tools.map((t) => t.name);

    expect(names[0]).toBe(SEARCH_OPS_TOOL_NAME);
    expect(names).toContain(CALL_OP_TOOL_NAME);
    expect(names).toHaveLength(2 + ALWAYS_ON_SLUGS.length);
    expect(names.length).toBeLessThan(OPERATIONS.length);
  });

  it('keeps the whole tools/list response under the context budget', async () => {
    // The reason this feature exists. The full table is tens of kilobytes of
    // JSON Schema re-sent on every turn; the compact one has to stay small
    // enough that nobody has to think about it. 8 KB is the ceiling — if a new
    // always-on operation pushes past it, drop one rather than raising this.
    const { raw } = await listTools();
    expect(Buffer.byteLength(raw, 'utf8')).toBeLessThan(8 * 1024);
  });

  it('is dramatically smaller than the full table it replaces', async () => {
    const compact = await listTools();
    const full = await listTools('?tools=full');
    expect(Buffer.byteLength(compact.raw)).toBeLessThan(Buffer.byteLength(full.raw) / 3);
  });

  it('only makes always-on an operation this surface already serves', () => {
    // The facade must never widen the table: every always-on slug is a catalog
    // operation, and a host filter that removes one removes it from here too.
    for (const slug of ALWAYS_ON_SLUGS) {
      expect(OPERATIONS.map((op) => op.slug)).toContain(slug);
    }
  });
});

describe('?tools=full serves the original per-op table', () => {
  it('lists one tool per public operation and no meta-tools', async () => {
    const { tools } = await listTools('?tools=full');
    expect(tools.map((t) => t.name).sort()).toEqual(OPERATIONS.map((op) => op.operationId).sort());
  });

  it('reads the mode off the request URL, defaulting to compact', () => {
    expect(resolveToolMode(rpc({}, '?tools=full'))).toBe('full');
    expect(resolveToolMode(rpc({}))).toBe('compact');
    // A typo must not take a working connection down.
    expect(resolveToolMode(rpc({}, '?tools=everything'))).toBe('compact');
  });

  it('lets the host override the query parameter outright', async () => {
    const { tools } = await listTools('?tools=full', { mode: 'compact' });
    expect(tools.map((t) => t.name)).toContain(SEARCH_OPS_TOOL_NAME);
    expect(tools).toHaveLength(2 + ALWAYS_ON_SLUGS.length);
  });
});

describe('search_ops says which operations are failing right now', () => {
  const [failing, working] = ['google-search.post', 'web-search.post'];
  const text = async (args: unknown, options: Parameters<typeof callTool>[2] = {}) =>
    (await callTool(SEARCH_OPS_TOOL_NAME, args, options)).content[0]!.text;
  type Answer = { matches: Array<{ slug: string; unavailableNow?: true }>; next: string };

  it('marks it, keeps it in its place, and tells the assistant what to do', async () => {
    const args = { query: 'search', limit: 50 };
    const plain = JSON.parse(await text(args)) as Answer;
    const marked = JSON.parse(
      await text(args, { unavailableOps: async () => new Set([failing]) }),
    ) as Answer;
    expect(marked.matches.map((m) => m.slug)).toEqual(plain.matches.map((m) => m.slug));
    expect(marked.matches.find((m) => m.slug === failing)?.unavailableNow).toBe(true);
    expect(marked.matches.find((m) => m.slug === working)).toBeDefined();
    expect(marked.matches.filter((m) => m.unavailableNow)).toHaveLength(1);
    expect(marked.next).toContain('Tell the person before you run it');
    expect(marked.next).toContain(CALL_OP_TOOL_NAME);
  });

  it('answers byte for byte as before when none of the matches is failing', async () => {
    const args = { query: working };
    const unavailableOps = async () => new Set(['some-other.get']);
    expect(await text(args, { unavailableOps })).toBe(await text(args));
    expect(await text(args)).not.toContain('unavailableNow');
  });

  it('asks the host only for a search that found something, and never stops a call', async () => {
    const unavailableOps = vi.fn(async () => new Set([failing]));
    await listTools('', { unavailableOps });
    await text({ query: '天气' }, { unavailableOps });
    const run = await callTool(
      CALL_OP_TOOL_NAME,
      { slug: failing, input: { query: 'x' } },
      { unavailableOps },
    );
    expect(run.isError).toBeFalsy();
    expect(unavailableOps).not.toHaveBeenCalled();
  });
});

describe('search_ops discovers exactly what this connection may run', () => {
  async function search(args: unknown, options: Parameters<typeof callTool>[2] = {}) {
    const result = await callTool(SEARCH_OPS_TOOL_NAME, args, options);
    return JSON.parse(result.content[0]!.text) as {
      matches: Array<{ slug: string; category: string; unitWeight: number; parameters: unknown[] }>;
      total: number;
      returned: number;
      matchedEveryTerm: boolean;
      widenedFromCategory?: string;
      categories: string[];
      next: string;
    };
  }

  // 2026-12-24: text with no a-z or 0-9 word used to be scored like an empty query, so a
  // request in another script came back with every operation and "matched every word".
  it.each(['天气', 'レストラン', '???'])(
    'answers %s with nothing and asks for English words, never the whole catalog',
    async (query) => {
      const found = await search({ query });
      expect(found).toMatchObject({ returned: 0, total: 0, matchedEveryTerm: false });
      expect(found.matches).toEqual([]);
      expect(found.next).toContain('English');
    },
  );

  it('still browses everything on an empty or blank query', async () => {
    for (const query of ['', '   ']) {
      const found = await search({ query });
      expect(found.total).toBeGreaterThan(10);
      expect(found.next).not.toContain('English');
    }
  });

  it('scores the readable words of a mixed-script query', async () => {
    const found = await search({ query: '天气 github' });
    expect(found.total).toBeGreaterThan(0);
    expect(found.matches.every((m) => m.slug.includes('github'))).toBe(true);
  });

  it('does not widen unreadable text out of a category into the whole catalog', async () => {
    const category = (await search({ query: '' })).categories[0]!;
    const found = await search({ query: '天气', category });
    expect(found).toMatchObject({ returned: 0, total: 0 });
    expect(found.widenedFromCategory).toBeUndefined();
    expect(found.next).toContain('English');
  });

  it('finds an operation by an intent word rather than by its slug', async () => {
    const found = await search({ query: 'repository stars' });
    expect(found.matches.map((m) => m.slug)).toContain('github-repo.get');
  });

  it('returns the cost and the parameters an agent needs to call it', async () => {
    const found = await search({ query: 'github-repo.get' });
    const match = found.matches[0]!;
    expect(match.slug).toBe('github-repo.get');
    expect(match.unitWeight).toBeGreaterThanOrEqual(1);
    expect(match.parameters.length).toBeGreaterThan(0);
  });

  it('browses the whole served catalog on an empty query', async () => {
    const found = await search({ query: '', limit: 50 });
    expect(found.total).toBe(OPERATIONS.length);
  });

  it('discovers an operation the old directory gate withheld', async () => {
    // Social Media was withheld from this surface until 2026-09-26. Discovery
    // has to reach it now, or the facade would still be hiding what the owner
    // decided to list.
    const found = await search({ query: 'reddit comment', limit: 50 });
    expect(found.matches.map((m) => m.slug)).toContain('reddit-oauth-post-comment.post');
  });

  it('inherits a host filter, so it can never out-list the tool table', async () => {
    const only = OPERATIONS[0]!;
    const found = await search({ query: '', limit: 50 }, { filter: (op) => op.slug === only.slug });
    expect(found.matches.map((m) => m.slug)).toEqual([only.slug]);
  });

  it('honors the category filter and the limit', async () => {
    const found = await search({ query: '', category: OPERATIONS[0]!.category, limit: 2 });
    expect(found.returned).toBeLessThanOrEqual(2);
    for (const match of found.matches) expect(match.category).toBe(OPERATIONS[0]!.category);
  });

  it('answers an unmatched query with an empty list and a way forward, not an error', async () => {
    const result = await callTool(SEARCH_OPS_TOOL_NAME, { query: 'zzzzz-nothing-matches-this' });
    expect(result.isError).toBeUndefined();
    const payload = JSON.parse(result.content[0]!.text) as { matches: unknown[]; next: string };
    expect(payload.matches).toHaveLength(0);
    expect(payload.next).toContain('broader');
  });

  it('narrows by every term whenever some operation matches them all', async () => {
    const strict = await search({ query: 'github repo', limit: 50 });
    expect(strict.matchedEveryTerm).toBe(true);
    expect(strict.matches[0]?.slug).toContain('github-repo');
    // Narrowed: far fewer than the whole served catalog.
    expect(strict.total).toBeLessThan(OPERATIONS.length / 4);
  });

  it('falls back to the closest matches for a sentence-shaped query, and says so', async () => {
    // 2026-10-07: one word in no operation made the strict search empty, and the
    // copilot told a user the catalog had no such operation.
    const result = await callTool(SEARCH_OPS_TOOL_NAME, {
      query: 'please show me the stars of a github repository at https://github.com/x/y',
    });
    const payload = JSON.parse(result.content[0]!.text) as {
      matches: Array<{ slug: string }>;
      matchedEveryTerm: boolean;
      next: string;
    };
    expect(payload.matchedEveryTerm).toBe(false);
    expect(payload.matches[0]?.slug).toBe('github-repo.get');
    expect(payload.next).toContain('closest matches');
  });

  // 2026-12-22: in 90 days 84 people connected upAPI to ChatGPT or Claude and 16 ever ran an
  // operation. An assistant searches in the user's words; these are requests that returned
  // nothing, or the wrong operation first, while the right one was listed. Each must put
  // its operation in the first three results.
  it.each([
    ['find restaurants near me with reviews', 'google-maps-reviews.get'],
    ['coffee shops in Toronto', 'google-maps-search.post'],
    ['take a picture of a webpage', 'screenshot.post'],
    ['summarize a youtube video', 'audio-transcribe.post'],
    ['transcribe podcast', 'audio-transcribe.post'],
    ['scrape a website', 'fetch-markdown.post'],
    ['read this article', 'fetch-markdown.post'],
    ['read text from an image', 'image-ocr.post'],
    ['keyword ranking', 'google-serp.get'],
    ['linkedin jobs for software engineer', 'linkedin-jobs-search.get'],
    ['reddit posts about a topic', 'reddit-search-posts.get'],
    ['temporary email address', 'email-generate-address.post'],
    ['sitemap of a site', 'sitemap-parse.get'],
  ])('answers "%s" with %s in the first three', async (query, slug) => {
    const found = await search({ query, limit: 3 });
    expect(found.matches.map((m) => m.slug)).toContain(slug);
  });

  it('keeps the platform a query names ahead of a rarer verb from another platform', async () => {
    for (const query of ['follow a user on instagram', 'login to instagram']) {
      const found = await search({ query, limit: 3 });
      expect(found.matches[0]?.slug, query).toContain('instagram');
    }
  });

  it('does not read "store" or "location" as a request for a map', async () => {
    const store = await search({ query: 'app store reviews', limit: 3 });
    expect(store.matches[0]?.slug).not.toBe('google-maps-place.get');
    const ip = await search({ query: 'ip location lookup', limit: 3 });
    expect(ip.matches.map((m) => m.slug)).not.toContain('google-maps-place.get');
  });

  it.each([
    ['get audio transcript of a tiktok video', 'audio-transcribe.post'],
    ['email a screenshot', 'screenshot.post'],
  ])('keeps the capability in "%s" although it also names a platform', async (query, slug) => {
    const found = await search({ query, limit: 3 });
    expect(found.matches.map((m) => m.slug)).toContain(slug);
  });

  it('starts a job before it reads its result: the base operation leads on a tie', async () => {
    const found = await search({ query: 'transcribe podcast', limit: 3 });
    expect(found.matches[0]?.slug).toBe('audio-transcribe.post');
  });

  it('does not read "posts" as the POST verb every write operation ends in', async () => {
    const found = await search({ query: 'x posts by elon', limit: 50 });
    expect(found.total).toBeLessThan(OPERATIONS.length / 4);
  });

  it('still answers nothing for something the catalog does not do', async () => {
    expect((await search({ query: 'weather tomorrow' })).total).toBe(0);
  });

  it('maps everyday words only to words some operation is named by', async () => {
    for (const target of INTENT_WORD_TARGETS) {
      const found = await search({ query: target, limit: 1 });
      expect(found.matchedEveryTerm, target).toBe(true);
      expect(found.total, target).toBeGreaterThan(0);
    }
  });

  it('describes itself by what is served, and by nothing that is not', async () => {
    const description = (list: Awaited<ReturnType<typeof listTools>>) =>
      (list.tools.find((t) => t.name === SEARCH_OPS_TOOL_NAME) as { description?: string })
        .description ?? '';
    const all = description(await listTools());
    for (const [slug, label] of SEARCH_HIGHLIGHTS) {
      expect(
        OPERATIONS.some((op) => op.slug === slug),
        slug,
      ).toBe(true);
      expect(all).toContain(label);
    }
    expect(all).not.toMatch(/weather|package lookups/);
    const one = description(await listTools('', { filter: (op) => op.slug === 'github-repo.get' }));
    expect(one).toContain('GitHub repositories and issues');
    expect(one).not.toContain('Google Maps');
  });

  it('keeps a fallback match to operations sharing at least half the meaningful words', async () => {
    const half = await search({ query: 'github zzzzznope', limit: 50 });
    expect(half.matchedEveryTerm).toBe(false);
    // A word that matches nothing never widens the result beyond what the words
    // that did match find on their own.
    const githubAlone = await search({ query: 'github', limit: 50 });
    expect(half.total).toBeGreaterThan(0);
    expect(half.matches.map((m) => m.slug).sort()).toEqual(
      githubAlone.matches.map((m) => m.slug).sort(),
    );

    const third = await search({ query: 'github zzzzznope qqqqqnope', limit: 50 });
    expect(third.total).toBe(0);
  });

  // Issue #431 (2026-12-18): the nightly copilot eval searched "price of bitcoin in USD" and
  // "bitcoin" in Finance, got nothing, and told the user upAPI has no crypto price operation.
  it('finds an operation by a word only its parameter examples use', async () => {
    const sentence = await search({ query: 'price of bitcoin in USD' });
    expect(sentence.matches[0]?.slug).toBe('crypto-price.get');
    const inCategory = await search({ query: 'bitcoin', category: 'Finance' });
    expect(inCategory.matches.map((m) => m.slug)).toEqual(['crypto-price.get']);
  });

  it('never lets a parameter mention widen a word the catalog already uses for itself', async () => {
    // "markdown" has real homes (fetch-markdown, pdf-extract-text); a comment body
    // described as Markdown is not one of them.
    const markdown = await search({ query: 'markdown', limit: 50 });
    expect(markdown.matches.map((m) => m.slug)).toContain('fetch-markdown.post');
    expect(markdown.matches.map((m) => m.slug)).not.toContain('github-issue-comment.post');
  });

  // Issue #431 (2026-12-18): the eval looked for page-to-markdown under "Utility", saw only
  // the email operations, and said upAPI cannot do it; fetch-markdown.post is under "Tools".
  it('searches every category when the guessed one has nothing for the words, and says so', async () => {
    const widened = await search({ query: 'fetch page as markdown', category: 'Utility' });
    expect(widened.widenedFromCategory).toBe('Utility');
    expect(widened.matches[0]?.slug).toBe('fetch-markdown.post');
    expect(widened.next).toContain('"Utility"');

    // An empty query in a category is a browse, answered as asked.
    const browse = await search({ query: '', category: 'Utility', limit: 50 });
    expect(browse.widenedFromCategory).toBeUndefined();
    expect(browse.matches.every((m) => m.category === 'Utility')).toBe(true);

    // A category that has a match is never widened.
    const kept = await search({ query: 'bitcoin', category: 'Finance' });
    expect(kept.widenedFromCategory).toBeUndefined();
  });

  it('does not let a verb suffix every slug carries count as a match', async () => {
    // Measured before the fix: `screenshot.get` returned 71 `.get` operations with
    // screenshot.post outside the top ten; `get unicorns` returned 70.
    const guessedSuffix = await search({ query: 'screenshot.get', limit: 10 });
    expect(guessedSuffix.matchedEveryTerm).toBe(false);
    expect(guessedSuffix.matches[0]?.slug).toBe('screenshot.post');

    const verbOnly = await search({ query: 'get zzzzznope', limit: 10 });
    expect(verbOnly.total).toBe(0);
    const postOnly = await search({ query: 'post to zzzzznope', limit: 10 });
    expect(postOnly.total).toBe(0);
  });
});

describe('search_ops hands on what an agent must do before it acts as the user', () => {
  const specs = createUpapiToolSpecs({ caller: noopCaller });
  const withNotice = specs.filter((spec) => spec.notice !== undefined);

  async function matchFor(slug: string): Promise<Record<string, unknown> | undefined> {
    const result = await callTool(SEARCH_OPS_TOOL_NAME, { query: slug });
    const { matches } = JSON.parse(result.content[0]!.text) as {
      matches: Array<Record<string, unknown>>;
    };
    return matches.find((match) => match['slug'] === slug);
  }

  it('gives a post, a message and an application their whole notice, beside the clipped text', async () => {
    expect(withNotice.map((spec) => spec.slug)).toEqual(
      expect.arrayContaining([
        'reddit-oauth-post-comment.post',
        'github-issue-comment.post',
        'wellfound-apply.post',
        'chatous-send-message.post',
      ]),
    );
    for (const spec of withNotice) {
      const match = await matchFor(spec.slug);
      expect(match?.['beforeYouCall'], spec.slug).toBe(spec.notice);
      expect(spec.description, spec.slug).toContain(spec.notice);
    }
  });

  it('adds nothing to an operation without a notice', async () => {
    expect(await matchFor('github-repo.get')).not.toHaveProperty('beforeYouCall');
  });
});

describe('call_op is the per-op path, reached by slug', () => {
  it('executes through the same caller with the same slug and input', async () => {
    const caller = vi.fn(async () => ({ stars: 1 }));
    const target = OPERATIONS[0]!;
    const result = await callTool(
      CALL_OP_TOOL_NAME,
      { slug: target.slug, input: { a: 1 } },
      { caller },
    );
    expect(caller).toHaveBeenCalledWith(target.slug, { a: 1 });
    expect(result.isError).toBeUndefined();
  });

  it('substitutes an empty input when the agent sends none', async () => {
    const caller = vi.fn(async () => ({}));
    const target = OPERATIONS[0]!;
    await callTool(CALL_OP_TOOL_NAME, { slug: target.slug }, { caller });
    expect(caller).toHaveBeenCalledWith(target.slug, {});
  });

  it('refuses a host-filtered operation with the same NOT_FOUND the per-op path gives', async () => {
    const caller = vi.fn(async () => ({ leaked: true }));
    const [kept, hidden] = OPERATIONS;
    const filter = (op: { slug: string }) => op.slug === kept!.slug;

    const viaFacade = await callTool(CALL_OP_TOOL_NAME, { slug: hidden!.slug }, { caller, filter });
    const viaName = await callTool(hidden!.operationId, {}, { caller, filter });

    expect(caller).not.toHaveBeenCalled();
    expect(viaFacade.isError).toBe(true);
    expect(viaFacade.content[0]?.text).toContain('NOT_FOUND');
    expect(viaName.content[0]?.text).toContain('NOT_FOUND');
  });

  it('refuses an unknown slug without saying anything about why', async () => {
    const result = await callTool(CALL_OP_TOOL_NAME, { slug: 'no-such-op.get' });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({
      code: 'NOT_FOUND',
      message: 'Unknown tool "no-such-op.get".',
      next: { tool: 'search_ops' },
    });
  });

  it("surfaces an operation failure as a tool error carrying upAPI's code", async () => {
    const caller = vi.fn(async () => {
      throw Object.assign(new Error('Rate limit exceeded'), {
        code: 'RATE_LIMITED',
        status: 429,
        retryAfterSeconds: 60,
      });
    });
    const result = await callTool(CALL_OP_TOOL_NAME, { slug: OPERATIONS[0]!.slug }, { caller });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('RATE_LIMITED');
    expect(result.content[0]?.text).toContain('"retryAfterSeconds":60');
  });

  it('still runs a served operation that compact mode does not list', async () => {
    // Compact is a context-budget decision, not an access decision: the access
    // decision is the served set, and it is identical in both modes.
    const caller = vi.fn(async () => ({ ok: true }));
    const unlisted = OPERATIONS.find((op) => !ALWAYS_ON_SLUGS.includes(op.slug))!;
    const result = await callTool(unlisted.operationId, {}, { caller });
    expect(result.isError).toBeUndefined();
    expect(caller).toHaveBeenCalledWith(unlisted.slug, {});
  });
});

describe('annotations state what the meta-tools do', () => {
  it('marks search_ops read-only and closed-world', async () => {
    const { tools } = await listTools();
    const search = tools.find((t) => t.name === SEARCH_OPS_TOOL_NAME);
    expect(search?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it('never claims call_op is read-only or idempotent', async () => {
    // It dispatches to whatever the catalog offers; annotating it from today's
    // contents would be a promise about data that no diff would ever revisit.
    const { tools } = await listTools();
    const call = tools.find((t) => t.name === CALL_OP_TOOL_NAME);
    expect(call?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
  });

  it('holds the claim call_op makes about contents: exactly these operations are destructive', () => {
    // `destructiveHint: true` on the dispatcher is honest because it can reach
    // these three (each replaces or ends something on the caller's own Chatous
    // account). If the set changes, this fails and the dispatcher's comment in
    // facade.ts has to be revisited with it.
    const destructive = createUpapiToolSpecs({ caller: noopCaller })
      .filter((spec) => spec.annotations.destructiveHint)
      .map((spec) => spec.slug)
      .sort();
    expect(destructive).toEqual([
      'chatous-end-chat.post',
      'chatous-update-profile.post',
      'chatous-upload-profile-photo.post',
    ]);
  });
});

describe('authorization narrows the table, in both modes', () => {
  it('shows a caller without execute rights no operation, only the two meta-tools', async () => {
    const compact = await listTools('', { canExecute: false });
    expect(compact.tools.map((t) => t.name)).toEqual([SEARCH_OPS_TOOL_NAME, CALL_OP_TOOL_NAME]);

    // Full mode too: listing per-op tools a caller may not run would be a lie
    // with a tool call's worth of latency attached to discovering it.
    const full = await listTools('?tools=full', { canExecute: false });
    expect(full.tools.map((t) => t.name)).toEqual([SEARCH_OPS_TOOL_NAME]);
  });

  it('tells a caller without execute rights in the search answer how to get them', async () => {
    for (const query of ['web search', 'web search zzzunmatched']) {
      const refused = await callTool(SEARCH_OPS_TOOL_NAME, { query }, { canExecute: false });
      const { next } = JSON.parse(refused.content[0]!.text) as { next: string };
      expect(next).toContain('request_scopes with { "tiers": ["write"] }');

      const allowed = await callTool(SEARCH_OPS_TOOL_NAME, { query });
      expect(allowed.content[0]?.text).not.toContain('request_scopes');
    }
  });

  it('refuses execution by any route when execute rights are absent', async () => {
    const caller = vi.fn(async () => ({ leaked: true }));
    const target = OPERATIONS[0]!;
    for (const attempt of [
      callTool(CALL_OP_TOOL_NAME, { slug: target.slug }, { caller, canExecute: false }),
      callTool(target.operationId, {}, { caller, canExecute: false }),
    ]) {
      const result = await attempt;
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain('SCOPE_MISSING');
    }
    expect(caller).not.toHaveBeenCalled();
  });

  it('drops search_ops when catalog reads are not granted', async () => {
    const { tools } = await listTools('', { canSearch: false });
    expect(tools.map((t) => t.name)).not.toContain(SEARCH_OPS_TOOL_NAME);
    const result = await callTool(SEARCH_OPS_TOOL_NAME, { query: '' }, { canSearch: false });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('SCOPE_MISSING');
  });

  it('grants both by default, so a host with no scope model is unaffected', async () => {
    const { tools } = await listTools();
    expect(tools.map((t) => t.name)).toContain(SEARCH_OPS_TOOL_NAME);
    expect(tools.map((t) => t.name)).toContain(CALL_OP_TOOL_NAME);
  });
});
