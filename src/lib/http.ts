// Route-handler plumbing: stable error codes, correlation ids, body validation.
import { randomUUID } from 'node:crypto';
import { ZodError, type ZodType } from 'zod';
import { DomainError } from './db/ingest';
import { CsvHeaderError } from './sources/csv-inventory';

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public nextAction?: string,
  ) {
    super(message);
  }
}

type Handler<C> = (req: Request, ctx: C) => Promise<Response>;

/** Wrap a route handler: ApiError/ZodError become sanitized JSON; anything else is a logged 500. */
export function route<C = unknown>(fn: Handler<C>): Handler<C> {
  return async (req, ctx) => {
    try {
      return await fn(req, ctx);
    } catch (e) {
      const correlationId = randomUUID();
      if (e instanceof ApiError) {
        return Response.json({ error: { code: e.code, message: e.message, correlationId, nextAction: e.nextAction } }, { status: e.status });
      }
      if (e instanceof ZodError) {
        const message = e.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
        return Response.json({ error: { code: 'invalid_request', message, correlationId, nextAction: 'Correct the request and try again.' } }, { status: 400 });
      }
      // Typed domain errors (src/lib/db/ingest.ts, CSV parsers) carry user-safe messages.
      if (e instanceof DomainError) {
        const code = e.code;
        const status = code.endsWith('_not_found') || code === 'unknown_source' ? 404 : 409;
        return Response.json({ error: { code, message: e.message, correlationId, nextAction: 'Reload the page to see the current state.' } }, { status });
      }
      if (e instanceof CsvHeaderError) {
        return Response.json({ error: { code: 'invalid_csv', message: e.message, correlationId, nextAction: 'Download the template and match its column names.' } }, { status: 400 });
      }
      // Log the message only (no request bodies, no rows).
      console.error(`[${correlationId}] ${new URL(req.url).pathname}: ${e instanceof Error ? e.message : 'unknown error'}`);
      return Response.json(
        { error: { code: 'internal_error', message: 'Something went wrong on the server.', correlationId, nextAction: 'Retry. If it keeps failing, quote the correlation id.' } },
        { status: 500 },
      );
    }
  };
}

export async function parseBody<T>(req: Request, schema: ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    throw new ApiError(400, 'invalid_json', 'Request body must be JSON.');
  }
  return schema.parse(raw);
}

export function parseQuery<T>(req: Request, schema: ZodType<T>): T {
  return schema.parse(Object.fromEntries(new URL(req.url).searchParams));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function uuidParam(v: string): string {
  if (!UUID.test(v)) throw new ApiError(404, 'not_found', 'Record not found.');
  return v;
}
