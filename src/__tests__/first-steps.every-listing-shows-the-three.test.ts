import { describe, expect, it } from 'vitest';
import { CLAUDE_LISTING_SLUGS, DIRECTORY_FLAGSHIP_SLUGS } from '../directory.js';

// The same three as FIRST_STEPS in apps/web/src/lib/account-tools/first-steps.ts, whose test pins them.
describe('the first steps an assistant is told to offer', () => {
  it.each(['fetch-markdown.post', 'screenshot.post', 'pdf-extract-text.post'])(
    '%s is listed by name in the ChatGPT and Claude listings',
    (operation) => {
      expect(DIRECTORY_FLAGSHIP_SLUGS).toContain(operation);
      expect(CLAUDE_LISTING_SLUGS).toContain(operation);
    },
  );
});
