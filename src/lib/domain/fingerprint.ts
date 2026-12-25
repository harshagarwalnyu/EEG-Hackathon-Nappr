import { createHash } from 'node:crypto';

/** Stable sha256 hex over ordered parts. null/undefined hash as empty string. */
export function fingerprint(...parts: (string | number | boolean | null | undefined)[]): string {
  return createHash('sha256').update(parts.map((p) => (p ?? '').toString()).join('\u001f')).digest('hex');
}
