import type { McpToolAnnotations, ToolCallResult, UpapiToolSpec } from './tools.js';
import type { Tier } from './tiers.js';
import { renderDenial } from './denial.js';

/**
 * The COMPACT tool surface: `search_ops` + `call_op` instead of one tool per
 * operation.
 *
 * A hosted MCP connection pays for its tool table on every single turn — the
 * whole `tools/list` result is re-sent as context. upAPI's public catalog is
 * about a hundred operations and each carries the worker's real JSON Schema,
 * so the full table is about a hundred kilobytes (99 KB of names, descriptions
 * and schemas alone, measured 2026-09-26), far into the range where
 * clients start reporting degraded tool selection. The compact table is two
 * meta-tools plus a handful of always-on operations, and it stays a few
 * kilobytes no matter how large the catalog grows.
 *
 * Nothing here is a second execution path. `call_op` resolves a slug against the
 * SAME `UpapiToolSpec` objects the per-op tools are built from and invokes
 * `spec.call`, so metering, gating, error rendering, and any host `filter` are
 * byte-identical — a caller cannot reach anything through the facade that the
 * per-op table would not have exposed.
 */

// Declared in a leaf module so a browser bundle can read the names without
// reaching this file's import graph (the MCP SDK, ajv, the transport). Re-
// exported here so every existing importer keeps working and there is still one
// definition of each name.
export { CALL_OP_TOOL_NAME, SEARCH_OPS_TOOL_NAME } from './tool-names.js';
import { CALL_OP_TOOL_NAME, SEARCH_OPS_TOOL_NAME } from './tool-names.js';
import { hasNoScorableWord, queryTermsOf, SEARCH_IN_ENGLISH_HINT } from './query-terms.js';

/**
 * The operations that stay on the tool table as full tools in compact mode.
 *
 * These exist so the common case needs no discovery round-trip at all: an agent
 * asked to "look this up" can act immediately, and only reaches for `search_ops`
 * when it wants something else. Two, because each one costs its whole JSON
 * Schema in context and the budget test caps the compact table. (There were
 * three until 2026-12-10, when `wikipedia-article.get` left the catalog with the
 * other free-API wrappers: `docs/history/2026-12-10-lean-catalog.md`.)
 *
 * Chosen as the two highest-frequency intents an agent forms WITHOUT being
 * told upAPI exists — open-web retrieval and a repository lookup — mapped
 * onto the catalog:
 *
 *  - `web-search.post` — the general retrieval primitive; anything an agent
 *    cannot answer from context starts here.
 *  - `github-repo.get` — the dev-tools catalog's most requested single lookup,
 *    and the one an agent reaches for while reasoning about code.
 *
 * `reddit-search-posts.get` would otherwise be an obvious third pick by raw
 * demand. It was kept out while the hosted surface withheld Social Media (until
 * 2026-09-26); promoting it now is a context-budget decision, not a scope one.
 * The facade must never widen the table, so the always-on set is intersected
 * with what the transport already decided to serve (see `createFacadeEntries`).
 */
export const ALWAYS_ON_SLUGS: readonly string[] = ['web-search.post', 'github-repo.get'];

/**
 * Anything a tool table can list and a client can call.
 *
 * `UpapiToolSpec` satisfies this structurally, so per-op tools and the two
 * meta-tools flow through one listing path and one dispatch path in `http.ts`
 * rather than each growing its own branch.
 */
export type McpToolEntry = {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: McpToolAnnotations;
  /** Permission tier this tool needs (`search_ops` reads, `call_op` spends quota). */
  tier: Tier;
  call: (input: unknown) => Promise<ToolCallResult>;
};

/**
 * The one "no such tool" answer, shared by the per-op path and `call_op`.
 *
 * Reported as a failed CALL rather than a protocol error, and saying nothing
 * about WHY the name is absent: from the caller's side a withheld operation, a
 * typo, and an operation that never existed are the same fact, and the tool
 * table is already filtered to what this caller may invoke.
 */
export function toolNotFound(name: string): ToolCallResult {
  return renderDenial({
    code: 'NOT_FOUND',
    message: `Unknown tool "${name}".`,
    next: { tool: SEARCH_OPS_TOOL_NAME },
  });
}

/** Refusal for a tool this connection is authenticated for but not authorized to use. */
export function toolForbidden(message: string): ToolCallResult {
  return renderDenial({
    code: 'SCOPE_MISSING',
    message: `This connection lacks permission: ${message}`,
    next: { tool: 'request_scopes', args: { tiers: ['write'] } },
  });
}

export const EXECUTE_FORBIDDEN_MESSAGE =
  'running operations needs the "Create and edit" permission.';
export const SEARCH_FORBIDDEN_MESSAGE =
  'searching the catalog needs the "Read your data" permission.';

/**
 * `search_ops` reads an in-process table built from the SDK catalog at import
 * time. It reaches no network, touches no upstream, and returns the same answer
 * for the same arguments — so unlike every operation tool on this surface it is
 * genuinely closed-world.
 */
const SEARCH_ANNOTATIONS: McpToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/**
 * `call_op` is a DISPATCHER, and its annotations describe the mechanism rather
 * than today's catalog contents.
 *
 * Every operation this surface currently exposes is a third-party read, so it is
 * tempting to mark `call_op` read-only and idempotent. That would be a promise
 * about DATA, not about code: the set it can reach is whatever the transport
 * lists, and a single future operation in a listed category would silently
 * convert a "safe to auto-run" annotation into a false one, with no diff to
 * review. So the honest hints for the mechanism are: not read-only (it can run
 * whatever the catalog offers), not idempotent (repeats are as repeatable as the
 * operation chosen), and open-world (every upAPI operation exists to reach a
 * system upAPI does not own).
 *
 * `destructiveHint: true` for the same reason: the dispatcher can reach
 * destructive operations (chatous-update-profile, chatous-upload-profile-photo
 * and chatous-end-chat each replace or end something on the caller's own
 * account). It matches `execute_typescript` in code-mode.ts. `facade.test.ts`
 * pins exactly which operations are destructive, so a change in that set shows
 * up in review rather than at a host's runtime.
 */
const CALL_ANNOTATIONS: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

const SEARCH_INPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    query: {
      type: 'string',
      description:
        'What you want to do, in plain words — e.g. "search the web", "github repository stats", "convert currency". Pass an empty string to browse everything.',
    },
    category: {
      type: 'string',
      description:
        'Restrict to one catalog category, e.g. "Search", "Developer Tools", "Maps". Case-insensitive.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 50,
      default: 10,
      description: 'Maximum operations to return. Defaults to 10.',
    },
  },
  required: ['query'],
  additionalProperties: false,
};

const CALL_INPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    slug: {
      type: 'string',
      description: 'Operation slug exactly as `search_ops` returned it, e.g. "github-repo.get".',
    },
    input: {
      type: 'object',
      description:
        "The operation's own arguments, matching the parameters `search_ops` listed for it. Omit for an operation that takes none.",
      additionalProperties: true,
    },
  },
  required: ['slug'],
  additionalProperties: false,
};

/** Result descriptions are clipped: a 26-row answer must stay cheap to read. */
const MAX_SUMMARY_LENGTH = 180;

function clip(text: string, max = MAX_SUMMARY_LENGTH): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= max) return collapsed;
  return `${collapsed.slice(0, max - 1).trimEnd()}…`;
}

type ParameterSummary = { name: string; type: string; required: boolean };

/**
 * The operation's parameters, flattened to name/type/required.
 *
 * Deliberately NOT the whole JSON Schema: reproducing it here would rebuild the
 * exact context cost the facade exists to avoid. An agent that needs the full
 * contract calls the operation and reads the classified `INVALID_INPUT` failure,
 * or switches this connection to `?tools=full`.
 */
function summarizeParameters(schema: Record<string, unknown>): ParameterSummary[] {
  const properties = schema['properties'];
  if (typeof properties !== 'object' || properties === null) return [];
  const required = new Set(
    Array.isArray(schema['required']) ? (schema['required'] as string[]) : [],
  );
  return Object.entries(properties as Record<string, unknown>).map(([name, raw]) => {
    const field = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
    const type = field['type'];
    return {
      name,
      type: typeof type === 'string' ? type : Array.isArray(type) ? type.join('|') : 'any',
      required: required.has(name),
    };
  });
}

type SearchMatch = {
  slug: string;
  title: string;
  description: string;
  category: string;
  unitWeight: number;
  parameters: ParameterSummary[];
  /**
   * The operation's own notice ("Ask the user to approve the exact text ..."), never clipped.
   * The per-op table carries it in its description; an agent that only searches reads it here.
   */
  beforeYouCall?: string;
  /** Only there when true: the latest runs of this operation failed on our side. */
  unavailableNow?: true;
};

/**
 * The slugs whose latest runs failed on our side, as the host sees it. Asked once per search and
 * never for another call. It must answer quickly and must not throw: the search waits for it.
 */
export type UnavailableOps = () => Promise<ReadonlySet<string>>;

/** Said once per answer that holds a marked match. */
const UNAVAILABLE_HINT =
  ' The latest runs of an operation marked unavailableNow failed on our side. Tell the person before you run it, and use another operation if one does the job.';

/**
 * Score one operation against the query terms.
 *
 * Ordinary substring matching over the fields an author already wrote, weighted
 * so an exact slug beats a passing mention in prose. Returns 0 for no match, and
 * every term must hit something — an agent asking for "github issues" should not
 * be handed every operation that merely says "github".
 */
function scoreOperation(
  spec: UpapiToolSpec,
  terms: string[],
  byParameter: ReadonlySet<string>,
): number {
  if (terms.length === 0) return 1;
  const perTerm = termScores(spec, terms, byParameter);
  return perTerm.includes(0) ? 0 : perTerm.reduce((sum, value) => sum + value, 0);
}

/**
 * Each term's best score against one operation; 0 where the term hits nothing. A term in
 * `byParameter` may also hit the operation's parameter names and descriptions.
 */
function termScores(
  spec: UpapiToolSpec,
  terms: string[],
  byParameter: ReadonlySet<string> = new Set(),
): number[] {
  const slug = spec.slug.toLowerCase();
  const title = spec.title.toLowerCase();
  const summary = spec.summary.toLowerCase();
  const category = spec.category.toLowerCase();
  const tags = spec.tags.map((tag) => tag.toLowerCase());
  const parameters = byParameter.size > 0 ? parameterText(spec.inputSchema) : '';

  return terms.map((term) => {
    let best = 0;
    if (slug === term) best = 100;
    else if (slug.includes(term)) best = Math.max(best, 40);
    if (title.includes(term)) best = Math.max(best, 30);
    if (tags.some((tag) => tag.includes(term))) best = Math.max(best, 20);
    if (category.includes(term)) best = Math.max(best, 15);
    if (summary.includes(term)) best = Math.max(best, 10);
    if (byParameter.has(term) && parameters.includes(term)) best = Math.max(best, PARAMETER_SCORE);
    return best;
  });
}

/** The weight of a term found only in a parameter's name or description: the lowest. */
const PARAMETER_SCORE = 5;

/**
 * The operation's parameter names and descriptions, lowercased, for search only.
 *
 * WHY (2026-12-19, issue #431): the nightly copilot eval asked "What is the current price of
 * Bitcoin in USD?" and the model searched "price of bitcoin in USD" and "bitcoin" in Finance.
 * Both came back empty, so it told the user upAPI has no crypto price operation. It does:
 * `crypto-price.get`, whose summary says "crypto prices" but names no coin. The words people
 * actually type ("bitcoin", "usd") live in its PARAMETER descriptions ("CoinGecko coin ids
 * (e.g. bitcoin,ethereum,solana)", "quote currencies (e.g. usd,eur,btc)"). They score lowest
 * of all fields (5, below the summary's 10), so a parameter example never outranks an
 * operation that is actually about the word.
 */
function parameterText(schema: Record<string, unknown>): string {
  const properties = schema['properties'];
  if (typeof properties !== 'object' || properties === null) return '';
  const parts: string[] = [];
  for (const [name, raw] of Object.entries(properties as Record<string, unknown>)) {
    parts.push(name);
    const description = (raw as Record<string, unknown> | null)?.['description'];
    if (typeof description === 'string') parts.push(description);
  }
  return parts.join(' ').toLowerCase();
}

/**
 * The terms that may be looked up in parameter text: those that hit NO operation's own words
 * (slug, title, tags, category, summary) anywhere in the catalog. A word with a real home,
 * "github" or "markdown", is answered by that home alone, so a parameter that merely mentions
 * it ("Markdown body of the comment") cannot add an operation to its results. Only a word the
 * catalog never uses for itself, "bitcoin" or "usd", falls through to the parameter examples.
 */
function parameterTerms(specs: readonly UpapiToolSpec[], terms: string[]): Set<string> {
  const unhomed = new Set<string>();
  for (const term of new Set(terms)) {
    if (!specs.some((spec) => (termScores(spec, [term])[0] ?? 0) > 0)) unhomed.add(term);
  }
  return unhomed;
}

/**
 * Words that carry no intent in a sentence-shaped query. Dropped ONLY for the
 * closest-match fallback, where a filler word that happens to sit inside some
 * summary ("a", "the", "com" from a pasted URL) would otherwise count as a hit.
 *
 * The HTTP verbs and catalogue words are here because every slug ends in one:
 * counted, a guessed `screenshot.get` half-matched all 71 `.get` operations and
 * `post to mastodon` every `.post` one, with screenshot.post nowhere in the top ten.
 */
const FALLBACK_IGNORED_TERMS = new Set([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'api',
  'apis',
  'endpoint',
  'operation',
  'operations',
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'into',
  'onto',
  'about',
  'please',
  'can',
  'you',
  'your',
  'how',
  'what',
  'which',
  'want',
  'need',
  'use',
  'using',
  'take',
  'make',
  'give',
  'show',
  'tell',
  'find',
  'some',
  'any',
  'http',
  'https',
  'www',
  'com',
  'org',
  'net',
]);

/**
 * The closest matches when no operation matches every term.
 *
 * WHY. Agents phrase searches as sentences ("take a full-page screenshot of a web
 * page") or paste the URL they are working on, and one word that appears in no
 * operation made the strict search return nothing — after which the copilot told
 * a user that upAPI has no screenshot operation (eval run 37600000199,
 * 2026-10-07). Strict matching stays the first answer whenever it finds
 * anything, so "github issues" still narrows to issue operations; this runs only
 * on an empty strict result, ranks by how many meaningful words matched, and
 * keeps only operations that matched at least half of them, so one shared word
 * cannot surface the whole catalog.
 */
function closestSpecs(
  specs: readonly UpapiToolSpec[],
  terms: string[],
  catalog: readonly UpapiToolSpec[],
): Array<{ spec: UpapiToolSpec; matched: number; score: number }> {
  // Deduplicated, so "a web page ... the page" cannot count one word twice.
  const meaningful = [
    ...new Set(terms.filter((term) => term.length >= 3 && !FALLBACK_IGNORED_TERMS.has(term))),
  ];
  if (meaningful.length === 0) return [];

  // Each word is looked up as typed, in the singular, and as the catalog words it stands
  // for. A word none of those finds anywhere may also hit a parameter example.
  const variants = meaningful.map((term) => fallbackVariants(term));
  const byParameter = new Set(
    meaningful.filter(
      (_, index) => parameterTerms(catalog, variants[index]!).size === variants[index]!.length,
    ),
  );
  const scoreTerm = (spec: UpapiToolSpec, index: number): number => {
    const term = meaningful[index]!;
    let best = 0;
    for (const variant of variants[index]!) {
      const implied = (INTENT_WORDS[term] ?? INTENT_WORDS[singular(term)] ?? []).includes(variant);
      const own = !implied;
      const score =
        termScores(
          spec,
          [variant],
          own && byParameter.has(term) ? new Set([variant]) : undefined,
        )[0] ?? 0;
      // A catalog word the query only IMPLIED ranks below one the query actually used, and
      // a stem counts as a mention, never a name: "stars" must not rank the operation
      // that STARS a repository above the one that reports its stars.
      const cap = implied ? ALIAS_SCORE_CAP : variant === term ? Infinity : STEM_SCORE_CAP;
      best = Math.max(best, Math.min(score, cap));
    }
    return best;
  };

  // How much a word tells us. Only a word some operation is NAMED by (slug, title, tag or
  // category) is weighed by how few it names: "ocr" names 3 operations of 110 and outweighs
  // "user", which names 40. A word found only in prose or in a parameter example ("latest",
  // "software") gets a small fixed weight, because being rare in prose is an accident of
  // wording: weighed like a name, "topic" ranked a GitHub operation first for "reddit posts
  // about a topic".
  const weights = meaningful.map((_, index) => {
    let named = 0;
    let mentioned = 0;
    for (const spec of catalog) {
      const termScore = scoreTerm(spec, index);
      if (termScore >= NAMED_SCORE) named += 1;
      else if (termScore > 0) mentioned += 1;
    }
    if (named > 0) return Math.log(1 + catalog.length / named);
    return mentioned > 0 ? MENTION_WEIGHT : 0;
  });

  // A platform is a first slug word at least three operations share ("instagram",
  // "github", "google"). When the query names one, its operations get a fixed bonus:
  // enough that a rare verb ("follow", "login") does not put another platform's operation
  // first, not so much that a capability the query also named ("email a screenshot",
  // "audio transcript of a tiktok video") is pushed out by it.
  const families = new Map<string, number>();
  for (const spec of catalog) {
    const family = spec.slug.split('-')[0]!;
    families.set(family, (families.get(family) ?? 0) + 1);
  }
  const named = new Set(meaningful.filter((term) => (families.get(term) ?? 0) >= PLATFORM_MIN_OPS));

  // Unchanged rule: an operation must match at least half the meaningful words, counting
  // the ones that match nothing anywhere, so one shared word cannot surface the catalog.
  const needed = Math.ceil(meaningful.length / 2);
  const ranked: Array<{ spec: UpapiToolSpec; matched: number; score: number }> = [];
  for (const spec of specs) {
    let matched = 0;
    let score = 0;
    meaningful.forEach((_, index) => {
      const termScore = scoreTerm(spec, index);
      if (termScore === 0) return;
      matched += 1;
      score += termScore * weights[index]!;
    });
    if (matched < needed) continue;
    if (named.has(spec.slug.split('-')[0]!)) score += PLATFORM_BONUS;
    ranked.push({ spec, matched, score });
  }
  return ranked.sort(
    (a, b) =>
      b.score - a.score ||
      b.matched - a.matched ||
      // On a tie the base operation leads its variants: `audio-transcribe` before
      // `audio-transcribe-result`, which only reads what the first one started.
      a.spec.slug.length - b.spec.slug.length ||
      a.spec.slug.localeCompare(b.spec.slug),
  );
}

/** How many operations must share a first slug word for it to count as a platform. */
const PLATFORM_MIN_OPS = 3;
/** Added to the score of an operation on the platform the query named: one and a half slug hits. */
const PLATFORM_BONUS = 60;
/** The lowest score of a word found in a slug, title, tag or category (see `termScores`). */
const NAMED_SCORE = 15;
/** The weight of a word found only in summaries or parameter examples. */
const MENTION_WEIGHT = 0.3;
/** The most a singularised word can score: a mention in a summary. */
const STEM_SCORE_CAP = 10;
/** The most an implied catalog word can score: a tag hit. */
const ALIAS_SCORE_CAP = 20;

function singular(term: string): string {
  if (term.length > 4 && term.endsWith('ies')) return `${term.slice(0, -3)}y`;
  if (term.length > 3 && term.endsWith('s') && !term.endsWith('ss')) return term.slice(0, -1);
  return term;
}

function fallbackVariants(term: string): string[] {
  // "posts" must not become "post": every write operation's slug ends in it.
  const stem = singular(term);
  const base = FALLBACK_IGNORED_TERMS.has(stem) ? term : stem;
  return [...new Set([term, base, ...(INTENT_WORDS[term] ?? INTENT_WORDS[stem] ?? [])])];
}

/**
 * Everyday words, mapped to the word the catalog uses for the same thing.
 *
 * WHY (2026-12-22). In the 90 days before, 84 people connected upAPI to ChatGPT or Claude
 * and 16 of them ever ran an operation. An assistant searches in the user's words, and the
 * catalog is written in its own: "find restaurants near me with reviews" returned nothing
 * while `google-maps-search` and `google-maps-reviews` were both listed, and "take a
 * picture of a webpage" returned an Instagram operation. Only words measured to miss are
 * here; each maps to a word some operation's slug, title or tags already carry, and
 * `facade.test.ts` fails when one stops naming anything.
 *
 * Fallback only: a query whose own words all match is answered by those words alone.
 */
const INTENT_WORDS: Readonly<Record<string, readonly string[]>> = {
  // Places
  restaurant: ['maps'],
  cafe: ['maps'],
  coffee: ['maps'],
  shop: ['maps'],
  hotel: ['maps'],
  nearby: ['maps'],
  near: ['maps'],
  directions: ['maps'],
  // People and accounts
  follower: ['profile'],
  following: ['profile'],
  bio: ['profile'],
  // Pages
  picture: ['screenshot'],
  snapshot: ['screenshot'],
  webpage: ['markdown', 'screenshot'],
  website: ['markdown', 'screenshot'],
  site: ['markdown'],
  article: ['markdown'],
  blog: ['markdown'],
  scrape: ['markdown'],
  crawl: ['markdown', 'sitemap'],
  // Audio and images
  transcript: ['transcribe'],
  caption: ['transcribe'],
  podcast: ['transcribe'],
  summarize: ['transcribe', 'markdown'],
  handwriting: ['ocr'],
  scan: ['ocr'],
  // Search
  keyword: ['serp'],
  ranking: ['serp'],
  rank: ['serp'],
  // Work
  gig: ['freelance'],
  career: ['jobs'],
  vacancy: ['jobs'],
  // Email
  disposable: ['email'],
  inbox: ['email'],
};

/** Exported for the test that keeps every mapped word pointing at something real. */
export const INTENT_WORD_TARGETS: readonly string[] = [
  ...new Set(Object.values(INTENT_WORDS).flat()),
];

/**
 * What one catalog search returned, as counts only. It carries no query text: the
 * host reports it to analytics, and what a person asked for does not belong there.
 */
export type SearchOutcome = {
  /** Matches in the answer (at most the asked-for limit). */
  returned: number;
  /** Matches before the limit. 0 = the search came back empty. */
  total: number;
  /** False when nothing matched every word and the answer is the closest matches. */
  matchedEveryTerm: boolean;
  /**
   * Words the search could score. Only a-z and 0-9 count (accents are folded), so a query in
   * another script ("天气") has 0 and matches nothing: read it together with `queryEmpty`.
   */
  queryTerms: number;
  /** True when no query was typed at all: a browse of the catalog, not a search. */
  queryEmpty: boolean;
};

type SearchResult = {
  total: number;
  matches: SearchMatch[];
  matchedEveryTerm: boolean;
  /**
   * Set when a category was asked for, nothing in it matched the query, and the answer
   * comes from every category instead. See `searchSpecs`.
   */
  widenedFromCategory?: string;
};

function searchSpecs(
  specs: readonly UpapiToolSpec[],
  args: { query: string; category?: string; limit: number },
): SearchResult {
  const inAsked = searchWithin(specs, args);
  // A category is the agent's GUESS at where an operation lives, and the catalog has
  // neighbours an agent cannot tell apart from their names ("Tools" vs "Utility"). On
  // 2026-12-18 the nightly copilot eval looked for a page-to-markdown operation under
  // "Utility", found only the email operations there, and told the user upAPI cannot
  // fetch a page as markdown; `fetch-markdown.post` is under "Tools" (issue #431). So a
  // category search for real words that finds NOTHING searches every category, and says
  // so. An empty query in a category is a browse, and is answered as asked.
  if (inAsked.total > 0 || args.category === undefined || args.query.trim() === '') {
    return inAsked;
  }
  const everywhere = searchWithin(specs, { query: args.query, limit: args.limit });
  return everywhere.total > 0 ? { ...everywhere, widenedFromCategory: args.category } : inAsked;
}

function searchWithin(
  specs: readonly UpapiToolSpec[],
  args: { query: string; category?: string; limit: number },
): SearchResult {
  // Text with no scorable word is not a browse: answering it with every operation told the
  // agent that the whole catalog matched a request the search could not read.
  if (hasNoScorableWord(args.query)) return { total: 0, matches: [], matchedEveryTerm: false };
  const terms = queryTermsOf(args.query);
  // An agent that already knows the slug asks for the slug. `scoreOperation`'s
  // `slug === term` tier cannot serve that request: the split above removes every
  // `-` and `.`, and every operation slug contains one, so no term can ever equal
  // a slug. It went unnoticed while no two published slugs shared a prefix; the
  // moment `github-repo-contributors.get` shipped beside `github-repo.get` both
  // scored identically on the terms `github`/`repo`/`get` and the alphabetical
  // tie-break handed an exact request to its sibling. The whole query is matched
  // here instead, and it is a SEPARATE sort key rather than a bigger number,
  // because a score can always be out-summed by a query with more terms.
  const exactSlug = args.query.trim().toLowerCase();
  const wantedCategory = args.category?.trim().toLowerCase();

  const inCategory = wantedCategory
    ? specs.filter((spec) => spec.category.toLowerCase() === wantedCategory)
    : specs;

  const byParameter = parameterTerms(specs, terms);
  const scored: Array<{ spec: UpapiToolSpec; score: number; exact: boolean }> = [];
  for (const spec of inCategory) {
    const score = scoreOperation(spec, terms, byParameter);
    if (score > 0) scored.push({ spec, score, exact: spec.slug.toLowerCase() === exactSlug });
  }
  // Ties break on slug so the same query always returns the same order — an
  // agent re-running a search must not see the list reshuffle under it.
  scored.sort(
    (a, b) =>
      Number(b.exact) - Number(a.exact) ||
      b.score - a.score ||
      a.spec.slug.localeCompare(b.spec.slug),
  );

  const matchedEveryTerm = scored.length > 0 || terms.length === 0;
  const ranked: ReadonlyArray<{ spec: UpapiToolSpec }> = matchedEveryTerm
    ? scored
    : closestSpecs(inCategory, terms, specs);

  return {
    total: ranked.length,
    matchedEveryTerm,
    matches: ranked.slice(0, args.limit).map(({ spec }) => ({
      slug: spec.slug,
      title: spec.title,
      description: clip(spec.summary),
      category: spec.category,
      unitWeight: spec.unitWeight,
      parameters: summarizeParameters(spec.inputSchema),
      ...(spec.notice ? { beforeYouCall: spec.notice } : {}),
    })),
  };
}

/** What the agent should do next, given how the search went. */
function searchNextStep(
  returned: number,
  matchedEveryTerm: boolean,
  widenedFromCategory?: string,
  query = '',
  canExecute = true,
): string {
  if (returned === 0) {
    if (hasNoScorableWord(query)) return SEARCH_IN_ENGLISH_HINT;
    return 'No operation matched. Try fewer or broader words, or an empty query to browse everything.';
  }
  const call = `${CALL_OP_TOOL_NAME}: { "slug": "<slug>", "input": { … } }`;
  const run = canExecute
    ? `Run one with ${call}`
    : 'This connection may read but not run operations yet. Call request_scopes with ' +
      `{ "tiers": ["write"] } and give the user its link. Once they approve, run one with ${call}`;
  const widened = widenedFromCategory
    ? `Nothing in the "${widenedFromCategory}" category matched, so these come from every category. `
    : '';
  return matchedEveryTerm
    ? `${widened}${run}`
    : `${widened}No operation matched every word, so these are the closest matches, most words first. Check a description fits before you call it. ${run}`;
}

function readSearchArgs(input: unknown): { query: string; category?: string; limit: number } {
  const raw = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const query = typeof raw['query'] === 'string' ? raw['query'] : '';
  const category = typeof raw['category'] === 'string' ? raw['category'] : undefined;
  const limitRaw = Number(raw['limit']);
  const limit = Number.isFinite(limitRaw) ? Math.min(50, Math.max(1, Math.floor(limitRaw))) : 10;
  return category === undefined ? { query, limit } : { query, category, limit };
}

/**
 * What the catalog is for, in the words a person asks with. Each entry is shown only while
 * its operation is served, so the sentence cannot outlive the catalog it describes.
 */
export const SEARCH_HIGHLIGHTS: ReadonlyArray<readonly [slug: string, label: string]> = [
  ['web-search.post', 'web search'],
  ['fetch-markdown.post', 'any web page as Markdown'],
  ['screenshot.post', 'screenshots'],
  ['image-ocr.post', 'text from images and PDFs'],
  ['audio-transcribe.post', 'audio and video transcription'],
  ['google-maps-search.post', 'Google Maps places and reviews'],
  ['instagram-get-user-profile.post', 'Instagram profiles and posts'],
  ['tiktok-get-user-profile.post', 'TikTok profiles and videos'],
  ['reddit-search-posts.get', 'Reddit posts'],
  ['linkedin-jobs-search.get', 'job listings'],
  ['github-repo.get', 'GitHub repositories and issues'],
  ['crypto-price.get', 'crypto prices'],
];

/**
 * The two meta-tools, bound to the tool specs this transport decided to serve.
 *
 * `specs` is already filtered (directory exclusions, then any host filter), so
 * both meta-tools inherit that scope by construction rather than by re-applying
 * the same rules a second time and risking a different answer.
 */
export function createFacadeEntries(
  specs: readonly UpapiToolSpec[],
  {
    canExecute = true,
    unavailableOps,
  }: { canExecute?: boolean; unavailableOps?: UnavailableOps | undefined } = {},
): {
  search: McpToolEntry;
  /** `search.call` plus what it found, for a host that reports searches (see `SearchOutcome`). */
  searchWithOutcome: (
    input: unknown,
  ) => Promise<{ result: ToolCallResult; outcome: SearchOutcome }>;
  call: McpToolEntry;
  alwaysOn: UpapiToolSpec[];
} {
  const bySlug = new Map(specs.map((spec) => [spec.slug, spec]));
  const categories = [...new Set(specs.map((spec) => spec.category))].sort();

  // Only what this connection serves is advertised: an assistant that reads "weather" here
  // and finds no weather operation stops trusting the list (the old sentence promised
  // weather and package lookups for twelve days after both left the catalog, and never
  // mentioned social media, 67 of 110 operations).
  const highlights = SEARCH_HIGHLIGHTS.filter(([slug]) => bySlug.has(slug))
    .map(([, label]) => label)
    .join(', ');

  const searchWithOutcome = async (
    input: unknown,
  ): Promise<{ result: ToolCallResult; outcome: SearchOutcome }> => {
    const args = readSearchArgs(input);
    const found = searchSpecs(specs, args);
    const { total, matchedEveryTerm, widenedFromCategory } = found;
    const unavailable = found.matches.length > 0 ? await unavailableOps?.() : undefined;
    // Marked, not hidden and not moved: nobody is stopped from running one (it may work again), and
    // the same query keeps its order.
    const matches = found.matches.map((match) =>
      unavailable?.has(match.slug) ? { ...match, unavailableNow: true as const } : match,
    );
    const next = searchNextStep(
      matches.length,
      matchedEveryTerm,
      widenedFromCategory,
      args.query,
      canExecute,
    );
    const payload = {
      matches,
      returned: matches.length,
      total,
      matchedEveryTerm,
      ...(widenedFromCategory ? { widenedFromCategory } : {}),
      categories,
      next: matches.some((match) => match.unavailableNow) ? `${next}${UNAVAILABLE_HINT}` : next,
    };
    return {
      result: { content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }] },
      outcome: {
        returned: matches.length,
        total,
        matchedEveryTerm,
        queryTerms: queryTermsOf(args.query).length,
        queryEmpty: args.query.trim() === '',
      },
    };
  };

  const search: McpToolEntry = {
    name: SEARCH_OPS_TOOL_NAME,
    title: 'Search upAPI operations',
    description:
      `Find upAPI operations to call. upAPI is an API marketplace: ${specs.length} operations across ` +
      `${categories.length} categories (${categories.join(', ')}) — ${highlights}. Ask in plain words. ` +
      'Returns each match with its slug, what it does, its parameters, and what one call costs in quota units. Run one with ' +
      `\`${CALL_OP_TOOL_NAME}\`.`,
    inputSchema: SEARCH_INPUT_SCHEMA,
    annotations: SEARCH_ANNOTATIONS,
    tier: 'read',
    call: async (input: unknown): Promise<ToolCallResult> =>
      (await searchWithOutcome(input)).result,
  };

  const call: McpToolEntry = {
    name: CALL_OP_TOOL_NAME,
    title: 'Run an upAPI operation',
    description:
      `Run one upAPI operation by slug. Discover slugs and their parameters with \`${SEARCH_OPS_TOOL_NAME}\` ` +
      "first. Costs the operation's own quota units per call (1 for most, more for search/browser-backed " +
      'ones) — the exact figure is in the search result. Failures come back as a tool error carrying ' +
      "upAPI's error code, not as a broken session.",
    inputSchema: CALL_INPUT_SCHEMA,
    annotations: CALL_ANNOTATIONS,
    tier: 'write',
    call: async (input: unknown): Promise<ToolCallResult> => {
      const raw = (typeof input === 'object' && input !== null ? input : {}) as Record<
        string,
        unknown
      >;
      const slug = typeof raw['slug'] === 'string' ? raw['slug'] : '';
      const spec = bySlug.get(slug);
      // Same answer the per-op table gives for a name it does not carry — an
      // operation a host filter removed must not become reachable, or
      // discoverable, by being named through the dispatcher instead.
      if (!spec) return toolNotFound(slug);
      const opInput = raw['input'];
      return spec.call(typeof opInput === 'object' && opInput !== null ? opInput : {});
    },
  };

  // Intersected with what is actually served: an always-on slug a host filter
  // removed, or the catalog dropped, is simply absent rather than resurrected.
  const alwaysOn = ALWAYS_ON_SLUGS.map((slug) => bySlug.get(slug)).filter(
    (spec): spec is UpapiToolSpec => spec !== undefined,
  );

  return { search, searchWithOutcome, call, alwaysOn };
}
