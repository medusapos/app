import { describe, expect, it } from 'vitest';
import { matchesWords } from './search-words';

describe('matchesWords', () => {
  it('finds parts of words in any order, ignoring case', () => {
    expect(matchesWords('LACE\t ad', ['Ada Lovelace'])).toBe(true);
  });

  it('requires every word but lets them match different fields', () => {
    expect(matchesWords('shirt lovelace', ['Ada Lovelace', 'Blue shirt'])).toBe(true);
    expect(matchesWords('hat lovelace', ['Ada Lovelace', 'Blue shirt'])).toBe(false);
  });

  it('ignores accents in both the field and the query', () => {
    expect(matchesWords('creme', ['Crème'])).toBe(true);
    expect(matchesWords('crème', ['creme'])).toBe(true);
  });

  it('keeps punctuation inside words', () => {
    expect(matchesWords('k-2', ['K-20'])).toBe(true);
    expect(matchesWords('k-2', ['k 2'])).toBe(false);
  });

  it('ignores punctuation around a word', () => {
    for (const query of ['(shirt)', '"blue shirt"', 'shirt,', 'shirt!', '+shirt', '€shirt']) {
      expect(matchesWords(query, ['Blue shirt']), query).toBe(true);
    }
    expect(matchesWords('(0.4)', ['0.4 mm nib'])).toBe(true);
    expect(matchesWords('0.4', ['0.4 mm nib'])).toBe(true);
    expect(matchesWords('0.4', ['04 mm'])).toBe(false);
  });

  it('keeps punctuation in the fields', () => {
    expect(matchesWords('bc', ['(b)c'])).toBe(false);
  });

  it('splits words at a no-break space and at control characters', () => {
    expect(matchesWords('shirt\u00a0blue', ['Blue shirt'])).toBe(true);
    expect(matchesWords('shirt\u0000blue', ['Blue shirt'])).toBe(true);
  });

  it('finds nothing for punctuation alone', () => {
    expect(matchesWords('!!', ['Mug'])).toBe(false);
    expect(matchesWords('- !', ['Mug - blue!'])).toBe(false);
  });

  it('matches blank queries even without fields', () => {
    expect(matchesWords('', [])).toBe(true);
    expect(matchesWords('  \t\n', [])).toBe(true);
    expect(matchesWords('\u0000 \u00a0', [])).toBe(true);
  });

  it('ignores missing fields', () => {
    expect(matchesWords('mug', [null, undefined, 'Mug'])).toBe(true);
    expect(matchesWords('null', [null, undefined])).toBe(false);
    expect(matchesWords('mug', [])).toBe(false);
  });
});
