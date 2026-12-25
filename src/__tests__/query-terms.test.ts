import { describe, expect, it } from 'vitest';
import { hasNoScorableWord, queryTermsOf } from '../query-terms.js';

describe('the words a catalog search scores', () => {
  it('lower-cases and splits on everything but a-z and 0-9', () => {
    expect(queryTermsOf('GitHub repo-stars v2!')).toEqual(['github', 'repo', 'stars', 'v2']);
  });

  it('folds accents, so a word is not cut at an accented letter', () => {
    expect(queryTermsOf('café près de Zürich')).toEqual(['cafe', 'pres', 'de', 'zurich']);
  });

  it('finds no word in another script or in punctuation', () => {
    expect(queryTermsOf('天气')).toEqual([]);
    expect(queryTermsOf('погода')).toEqual([]);
    expect(queryTermsOf('?!')).toEqual([]);
  });

  it('tells unreadable text from an empty query', () => {
    expect(hasNoScorableWord('天气')).toBe(true);
    expect(hasNoScorableWord('?!')).toBe(true);
    expect(hasNoScorableWord('')).toBe(false);
    expect(hasNoScorableWord('   ')).toBe(false);
    expect(hasNoScorableWord('天气 weather')).toBe(false);
  });
});
