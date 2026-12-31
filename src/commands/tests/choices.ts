/**
 * Formatting for the interactive test picker: one line per test, with the
 * highlighted test's goal shown in a wrapped block underneath the list.
 */

import { stripVTControlCharacters } from 'node:util';
import chalk from 'chalk';

interface PickerTest {
  id: string;
  name: string;
  goal?: string;
  status?: string;
}

const MAX_GOAL_LINES = 4;
const MAX_TEXT_WIDTH = 100;

/** Server text may contain newlines or escape codes, either of which breaks the list layout. */
function clean(text: string): string {
  return stripVTControlCharacters(text).replace(/\s+/g, ' ').trim();
}

function truncate(text: string, width: number): string {
  return text.length <= width ? text : `${text.slice(0, width - 1).trimEnd()}…`;
}

/** Goals often open by repeating the test name, which the list already shows. */
function goalWithoutName(name: string, goal: string): string {
  const text = clean(goal);
  if (!text.toLowerCase().startsWith(name.toLowerCase())) return text;
  return text.slice(name.length).replace(/^[\s:.\-–—]+/, '');
}

function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

export function toTestChoice(
  test: PickerTest,
  columns = 80,
): { name: string; value: string; short: string; description?: string } {
  const name = clean(test.name);
  const status = test.status ? ` [${clean(test.status)}]` : '';
  // 2 for the pointer column, 1 spare so the terminal never auto-wraps.
  const nameWidth = Math.max(columns - status.length - 3, 20);
  const textWidth = Math.max(Math.min(columns - 3, MAX_TEXT_WIDTH), 20);

  const goal = test.goal ? goalWithoutName(name, test.goal) : '';
  const lines = goal ? wrap(goal, textWidth).map((line) => truncate(line, textWidth)) : [];
  if (lines.length > MAX_GOAL_LINES) {
    lines.length = MAX_GOAL_LINES;
    lines[MAX_GOAL_LINES - 1] = `${truncate(lines[MAX_GOAL_LINES - 1]!, textWidth - 1)}…`;
  }

  return {
    name: `${truncate(name, nameWidth)}${chalk.dim(status)}`,
    value: test.id,
    short: name,
    description: lines.length ? lines.map((line) => chalk.gray(`  ${line}`)).join('\n') : undefined,
  };
}
