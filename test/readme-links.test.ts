// README links to the Frumo website must carry a named ref tag, so GitHub readers are counted by name
// (the site counts cli, report, x, devto, hn, field-notes and github; anything else lands in "other").
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const readme = readFileSync(join(root, 'README.md'), 'utf8');

// Mirrors NAMED_REFS in the frumo-site repo (src/ref.js).
const NAMED_REFS = ['cli', 'report', 'x', 'devto', 'hn', 'field-notes', 'github'];
const TOOL_URL = 'https://frumo.marianoventures.com/posthog-usage-audit?ref=github';

const siteLinks = (text: string): string[] => text.match(/https?:\/\/(?:[a-z0-9-]+\.)*frumo\.marianoventures\.com[^\s)\]>"'`]*/gi) ?? [];

describe('README links to the Frumo website', () => {
  it('points GitHub readers at the in-browser usage audit, tagged ref=github', () => {
    expect(readme).toContain(`](${TOOL_URL})`);
    const line = readme.split('\n').find((l) => l.includes(TOOL_URL)) ?? '';
    expect(line).toMatch(/In the browser \(no install\)/);
    expect(line).toMatch(/nothing is uploaded/);
    expect(line, 'no invented dollar amounts in the browser-tool line').not.toMatch(/\$\s?\d/);
    expect(readme.indexOf(TOOL_URL), 'the tool link sits near the top, before the Contents list').toBeLessThan(readme.indexOf('## Contents'));
  });

  it('keeps the homepage / waitlist link', () => {
    expect(readme).toContain('Website and waitlist: [frumo.marianoventures.com](https://frumo.marianoventures.com/?ref=github)');
  });

  it('every frumo.marianoventures.com link has exactly one named ref tag', () => {
    const links = siteLinks(readme);
    expect(links.length).toBeGreaterThanOrEqual(2);
    for (const link of links) {
      const url = new URL(link);
      expect(url.protocol, link).toBe('https:');
      expect(url.searchParams.getAll('ref'), `${link} needs one ?ref= from ${NAMED_REFS.join(', ')}`).toHaveLength(1);
      expect(NAMED_REFS, `${link} uses an unknown ref tag`).toContain(url.searchParams.get('ref'));
    }
  });

  it('the link finder catches untagged and unknown-tag links', () => {
    const bad = 'see https://frumo.marianoventures.com/ and [x](https://frumo.marianoventures.com/posthog-usage-audit?ref=readme)';
    const links = siteLinks(bad);
    expect(links).toEqual(['https://frumo.marianoventures.com/', 'https://frumo.marianoventures.com/posthog-usage-audit?ref=readme']);
    expect(links.filter((l) => NAMED_REFS.includes(new URL(l).searchParams.get('ref') ?? ''))).toEqual([]);
  });
});
