// Server-side configuration. Never import from client components.
export type AppMode = 'demo' | 'private';

export const env = {
  databaseUrl(): string {
    const v = process.env.DATABASE_URL;
    if (!v) throw new Error('DATABASE_URL is not set');
    return v;
  },
  /** Unset means demo (which can only ever serve synthetic demo workspaces). Anything else must be exact. */
  appMode(): AppMode {
    const v = process.env.APP_MODE;
    if (v === undefined || v === '' || v === 'demo') return 'demo';
    if (v === 'private') return 'private';
    throw new Error('APP_MODE must be "demo" or "private"');
  },
  liveResearchEnabled: () => process.env.LIVE_RESEARCH_ENABLED === 'true',
  scheduledRefreshEnabled: () => process.env.SCHEDULED_REFRESH_ENABLED === 'true',
  stringApiKey: () => process.env.STRING_AI_API_KEY || null,
  anthropicApiKey: () => process.env.ANTHROPIC_API_KEY || null,
  anthropicModel: () => process.env.ANTHROPIC_MODEL || null,
  internalJobSecret: () => process.env.INTERNAL_JOB_SECRET || null,
  /** Origin of the Netlify Server worker site. Unset: the app site's background function runs jobs. */
  workerOrigin: () => process.env.WORKER_ORIGIN?.replace(/\/$/, '') || null,
  appOrigin: () => (process.env.APP_ORIGIN || process.env.URL || 'http://localhost:3000').replace(/\/$/, ''),
  supabaseUrl: () => process.env.NEXT_PUBLIC_SUPABASE_URL || null,
  supabaseAnonKey: () => process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || null,
  onNetlify: () => Boolean(process.env.NETLIFY || process.env.NETLIFY_DEV || process.env.DEPLOY_ID),
  localAuthPassword: () => process.env.LOCAL_AUTH_PASSWORD || null,
};

export interface WhopConfig {
  apiKey: string;
  /** Whop account (company) that receives the events, `biz_…`. */
  companyId: string;
  environment: 'sandbox' | 'production';
  /** false = only synthetic records in demo workspaces may be published. */
  allowRealData: boolean;
}
/**
 * Optional Whop Conversion API publishing. Off unless WHOP_ENABLED is exactly "true" and both
 * credentials are present. Sandbox unless WHOP_ENVIRONMENT is exactly "production". Real (non-synthetic)
 * records are published only when WHOP_ALLOW_REAL_DATA is exactly "true".
 */
export function whopConfig(e: Record<string, string | undefined> = process.env): { config: WhopConfig | null; detail: string } {
  if (e.WHOP_ENABLED !== 'true') return { config: null, detail: 'Disabled (WHOP_ENABLED is not "true").' };
  if (!e.WHOP_API_KEY) return { config: null, detail: 'Enabled but WHOP_API_KEY is not set; nothing is sent.' };
  if (!/^biz_\w+$/.test(e.WHOP_COMPANY_ID ?? '')) return { config: null, detail: 'Enabled but WHOP_COMPANY_ID is not a biz_… id; nothing is sent.' };
  const environment = e.WHOP_ENVIRONMENT === 'production' ? 'production' : 'sandbox';
  const allowRealData = e.WHOP_ALLOW_REAL_DATA === 'true';
  return {
    config: { apiKey: e.WHOP_API_KEY, companyId: e.WHOP_COMPANY_ID!, environment, allowRealData },
    detail: `Enabled, ${environment}, ${allowRealData ? 'real data authorized' : 'synthetic demo data only'}.`,
  };
}

// Cost / abuse caps. Smaller values allowed per request, never larger.
export const LIMITS = {
  maxQueriesPerRun: 8,
  maxCandidatesPerRun: 15,
  maxConcurrentExternalCalls: 2,
  maxActiveJobsPerUser: 1,
  maxPaidRunsPerHour: 10, // per user; live research only
  externalTimeoutMs: 20_000,
  maxFetchBytes: 400_000,
  jobDeadlineMs: 10 * 60_000, // below Netlify's 15 min background limit
  leaseMs: 12 * 60_000,
} as const;
