// LLM access (Claude interprets public evidence, extracts contacts, drafts outreach).
// Two implementations: Anthropic (live) and fixture-llm.ts (deterministic, demo/tests).
// Whatever a client returns is re-validated by the parse* functions in schemas.ts.
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { env } from '../env';
import { buildPrompt, type Task, type TaskInput } from './prompts';
import { RAW_SCHEMAS } from './schemas';

export const DEFAULT_MODEL = 'claude-opus-5-5';

export interface LlmClient {
  mode: 'live' | 'fixture';
  /** Returns the model's raw JSON for the task. Callers MUST validate it (schemas.ts). */
  complete(task: Task, input: TaskInput): Promise<unknown>;
}

export type LlmErrorCode = 'malformed_output' | 'refused' | 'auth' | 'rate_limited' | 'api';
/** Messages are user-safe. */
export class LlmError extends Error {
  constructor(
    public code: LlmErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'LlmError';
  }
}

type ParseFn = (params: Record<string, unknown>, options?: Record<string, unknown>) => Promise<{ stop_reason: string | null; parsed_output: unknown }>;
/** Minimal surface of the SDK client we use, so tests can inject a fake. */
export interface AnthropicLike {
  beta: { messages: { parse: ParseFn } };
}

export function createAnthropicLlm(apiKey: string, client?: AnthropicLike): LlmClient {
  const sdk = client ?? (new Anthropic({ apiKey }) as unknown as AnthropicLike);
  const model = env.anthropicModel() ?? DEFAULT_MODEL;
  return {
    mode: 'live',
    async complete(task, input) {
      const { system, user } = buildPrompt(task, input);
      // Outreach is generated inside a synchronous request (60s platform limit); extraction runs in the worker.
      const quick = task === 'outreach';
      let note = '';
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const msg = await sdk.beta.messages.parse(
            {
              model,
              max_tokens: 16000,
              // Refusal fallback: on a safety-classifier decline the API re-runs the request on a fallback model.
              betas: ['server-side-fallback-2026-07-01'],
              fallbacks: 'default',
              system,
              messages: [{ role: 'user', content: user + note }],
              output_config: { effort: quick ? 'low' : 'medium', format: betaZodOutputFormat(RAW_SCHEMAS[task]) },
            },
            { timeout: quick ? 45_000 : 120_000, maxRetries: quick ? 0 : 1 },
          );
          if (msg.stop_reason === 'refusal') throw new LlmError('refused', 'The model declined this request');
          if (msg.parsed_output != null) return msg.parsed_output;
          note = '\n\nYour previous reply was not valid JSON for the required schema. Reply again with only schema-valid JSON.';
        } catch (e) {
          if (e instanceof LlmError) throw e;
          if (e instanceof Anthropic.AuthenticationError) throw new LlmError('auth', 'Anthropic rejected the API key (check ANTHROPIC_API_KEY)');
          if (e instanceof Anthropic.RateLimitError) throw new LlmError('rate_limited', 'Anthropic rate limit reached; retry later');
          if (e instanceof Anthropic.APIError) throw new LlmError('api', `Anthropic request failed${e.status ? ` (HTTP ${e.status})` : ''}`);
          // Anything else is the SDK failing to parse the model's output: one bounded repair retry.
          note = '\n\nYour previous reply could not be parsed. Reply again with only schema-valid JSON.';
        }
      }
      throw new LlmError('malformed_output', 'The model returned output that did not match the required schema');
    },
  };
}
