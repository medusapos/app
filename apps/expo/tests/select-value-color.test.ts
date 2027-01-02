import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

it('every SelectValue has the theme text colour, which TallyUI does not give it', () => {
  const dir = path.resolve(__dirname, '../components');
  const values = readdirSync(dir).filter((file) => file.endsWith('.tsx')).flatMap((file) =>
    (readFileSync(path.join(dir, file), 'utf8').match(/<SelectValue\b[^>]*>/g) ?? []).map((tag) => `${file}: ${tag}`));
  expect(values.length).toBeGreaterThan(0);
  expect(values.filter((value) => !/className="[^"]*\btext-foreground\b/.test(value))).toEqual([]);
});
