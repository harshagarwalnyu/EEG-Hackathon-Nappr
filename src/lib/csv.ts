// Minimal RFC 4180 CSV reader/writer shared by imports and export. No dependency.

/** Parse CSV text into rows of strings. Handles quotes, escaped quotes, CRLF and a BOM. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((f) => f.trim() !== ''));
}

/** Parse into objects keyed by lower-cased, trimmed header names. `row` is the 1-based data row number. */
export function parseCsvObjects(text: string): { headers: string[]; records: { row: number; values: Record<string, string> }[] } {
  const [head, ...body] = parseCsv(text);
  const headers = (head ?? []).map((h) => h.trim().toLowerCase());
  return {
    headers,
    records: body.map((r, i) => ({
      row: i + 1,
      values: Object.fromEntries(headers.map((h, j) => [h, (r[j] ?? '').trim()])),
    })),
  };
}

/**
 * Neutralize spreadsheet formula injection: a text cell whose first meaningful character
 * (after any leading whitespace/control characters) is a formula trigger gets a leading
 * apostrophe so Excel/Sheets treat it as text.
 */
export function neutralizeFormula(value: string): string {
  return /^[\s\u0000-\u001f]*[=+\-@|]/.test(value) || /^[\t\r]/.test(value) ? `'${value}` : value;
}

function cell(v: unknown): string {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'number' ? String(v) : neutralizeFormula(String(v));
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Serialize rows to RFC 4180 CSV (CRLF line endings). Strings are formula-neutralized; numbers are not. */
export function toCsv(rows: unknown[][]): string {
  return rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}
