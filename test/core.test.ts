import { describe, it, expect } from 'vitest';
import { stripAnsi } from '../src/core/ansi';

describe('stripAnsi', () => {
  it('removes SGR color codes', () => {
    expect(stripAnsi('\x1b[31merror\x1b[0m plain')).toBe('error plain');
    expect(stripAnsi('\x1b[1;32mbold green\x1b[0m')).toBe('bold green');
  });
  it('removes cursor/other CSI sequences', () => {
    expect(stripAnsi('a\x1b[2Kb')).toBe('ab');
    expect(stripAnsi('\x1b[?25lhidden\x1b[?25h')).toBe('hidden');
  });
  it('leaves plain text untouched', () => {
    expect(stripAnsi('Result: Succeeded\nTotal time: 6.9s')).toBe('Result: Succeeded\nTotal time: 6.9s');
  });
});
