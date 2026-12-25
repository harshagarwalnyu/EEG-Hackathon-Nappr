// Which research stack runs in this environment. Selection is explicit, by configuration:
// live is never silently replaced by the fixture provider.
import { createFixtureLlm } from '../ai/fixture-llm';
import { createAnthropicLlm, type LlmClient } from '../ai/llm';
import { env } from '../env';
import type { ResearchCapability } from '../../types/contracts';
import { createFixtureProvider } from './fixture-provider';
import { ProviderError, type ResearchProvider } from './provider';
import { createStringProvider } from './string';

export function researchCapability(): ResearchCapability {
  if (env.liveResearchEnabled()) {
    const missing = [!env.stringApiKey() && 'STRING_AI_API_KEY', !env.anthropicApiKey() && 'ANTHROPIC_API_KEY'].filter(Boolean);
    return missing.length
      ? { status: 'not configured', detail: `LIVE_RESEARCH_ENABLED=true but ${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} not set.` }
      : { status: 'live configured', detail: 'Discovery and research call String (public web) and Claude.' };
  }
  return env.appMode() === 'demo'
    ? { status: 'fixture', detail: 'Demo mode: research uses a labeled synthetic fixture provider. Set LIVE_RESEARCH_ENABLED=true with STRING_AI_API_KEY and ANTHROPIC_API_KEY for live research.' }
    : { status: 'not configured', detail: 'Live research is disabled. Set LIVE_RESEARCH_ENABLED=true, STRING_AI_API_KEY and ANTHROPIC_API_KEY.' };
}

export interface Providers {
  provider: ResearchProvider;
  llm: LlmClient;
  mode: 'live' | 'fixture';
}

/** Throws ProviderError('not_configured') when research cannot run; never substitutes another provider. */
export function getProviders(): Providers {
  const cap = researchCapability();
  if (cap.status === 'live configured')
    return { provider: createStringProvider(env.stringApiKey()!), llm: createAnthropicLlm(env.anthropicApiKey()!), mode: 'live' };
  if (cap.status === 'fixture') return { provider: createFixtureProvider(), llm: createFixtureLlm(), mode: 'fixture' };
  throw new ProviderError('not_configured', `Research is not configured. ${cap.detail}`);
}
