import { stripVTControlCharacters } from 'node:util';
import { describe, it, expect } from 'vitest';
import { toTestChoice } from '../../src/commands/tests/choices.js';

describe('toTestChoice', () => {
  it('keeps the row to one line and drops the repeated name from the goal', () => {
    const choice = toTestChoice(
      { id: '1', name: 'Header Logo Sanity', goal: 'Header Logo Sanity\n\nExpected: home loads' },
      80,
    );
    expect(stripVTControlCharacters(choice.name)).toBe('Header Logo Sanity');
    expect(stripVTControlCharacters(choice.description!)).toBe('  Expected: home loads');
  });

  it('truncates long names and goals to the terminal width', () => {
    const choice = toTestChoice(
      { id: '1', name: 'n'.repeat(100), goal: 'word '.repeat(200), status: 'active' },
      40,
    );
    const row = stripVTControlCharacters(choice.name);
    expect(row.length).toBeLessThanOrEqual(37);
    expect(row.endsWith('… [active]')).toBe(true);

    const lines = stripVTControlCharacters(choice.description!).split('\n');
    expect(lines).toHaveLength(4);
    expect(lines.every((line) => line.length < 40)).toBe(true);
    expect(lines[3]!.endsWith('…')).toBe(true);
  });
});
