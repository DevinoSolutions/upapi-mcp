/**
 * The words of a search query, as both catalog searches score them.
 *
 * Operation names, descriptions and tags are written in English, in a-z and 0-9. Combining
 * accents are folded first, so "café" scores as "cafe" instead of splitting into "caf"; letters
 * with no decomposition ("ß", "ø") still split the word. A query written
 * in another script has no scorable word: callers answer it with nothing and say why, never
 * with the whole catalog (2026-12-24; until then "天气" returned every operation).
 */
export function queryTermsOf(query: string): string[] {
  return query
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** True when the query has text but no word the catalog search can score. */
export function hasNoScorableWord(query: string): boolean {
  return query.trim() !== '' && queryTermsOf(query).length === 0;
}

export const SEARCH_IN_ENGLISH_HINT =
  'Operation names and descriptions are in English, so this query has no word the search can match. Search again with English words for what the user wants, or with an empty query to browse everything.';
