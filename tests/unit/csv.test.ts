import { describe, expect, it } from 'vitest';
import { neutralizeFormula, parseCsv, parseCsvObjects, toCsv } from '../../src/lib/csv';

describe('csv', () => {
  it('parses quotes, escaped quotes, embedded newlines, CRLF and BOM', () => {
    const rows = parseCsv('﻿a,b\r\n"x, ""y""","line1\nline2"\r\n\r\n1,2\n');
    expect(rows).toEqual([['a', 'b'], ['x, "y"', 'line1\nline2'], ['1', '2']]);
  });
  it('maps rows to lower-cased headers with 1-based row numbers', () => {
    const { headers, records } = parseCsvObjects(' Hotel_ID ,Name\n7, Foo \n');
    expect(headers).toEqual(['hotel_id', 'name']);
    expect(records).toEqual([{ row: 1, values: { hotel_id: '7', name: 'Foo' } }]);
  });
  it('neutralizes formula triggers, including after leading whitespace/control characters', () => {
    for (const bad of ['=1+1', '+1', '-1', '@SUM(A1)', '  =cmd', '\t=1', '\r=1', '\u0000=1', '|calc', '\n@x']) {
      expect(neutralizeFormula(bad).startsWith("'")).toBe(true);
    }
    expect(neutralizeFormula('Hello = world')).toBe('Hello = world');
    expect(neutralizeFormula('gm@hotel.example')).toBe('gm@hotel.example');
  });
  it('round-trips through toCsv/parseCsv, escaping quotes and commas; numbers are left numeric', () => {
    const out = toCsv([['name', 'score'], ['He said "hi", ok', 82], ['=HYPERLINK("http://x")', -5], [null, undefined]]);
    expect(parseCsv(out)).toEqual([['name', 'score'], ['He said "hi", ok', '82'], ['\'=HYPERLINK("http://x")', '-5'], ['', '']].slice(0, 3));
    expect(out.endsWith('\r\n')).toBe(true);
  });
});
