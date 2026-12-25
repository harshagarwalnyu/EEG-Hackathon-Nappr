// Partnership pipeline rules (pure). Stage changes are human assertions, so any move
// between two different stages is accepted; what differs is how it is recorded.
import { PIPELINE_STAGES, type PipelineStage } from '../../types/domain';

/** Stages a partnership progresses through, in order. closed_lost is an exit, not a step. */
export type FunnelStage = Exclude<PipelineStage, 'closed_lost'>;
export const FUNNEL_STAGES = PIPELINE_STAGES.filter((s): s is FunnelStage => s !== 'closed_lost');
const rank = (s: PipelineStage) => FUNNEL_STAGES.indexOf(s as FunnelStage);

export type TransitionKind = 'enter' | 'advance' | 'lost' | 'correction';

/**
 * enter: first stage for a lead · advance: forward (skipping allowed) · lost: exit to closed_lost ·
 * correction: backward move or reopening a lost partnership (recorded, never published as a conversion).
 * null = not a transition (same stage, or a lead that was never in the pipeline cannot be "lost").
 */
export function classifyTransition(from: PipelineStage | null, to: PipelineStage): TransitionKind | null {
  if (from === to) return null;
  if (from === null) return to === 'closed_lost' ? null : 'enter';
  if (to === 'closed_lost') return 'lost';
  if (from === 'closed_lost') return 'correction';
  return rank(to) > rank(from) ? 'advance' : 'correction';
}

/** True once the hotel has been contacted (used to keep the legacy lead status in step). */
export const impliesContacted = (s: PipelineStage) => s !== 'closed_lost' && rank(s) >= rank('contacted');

export interface FunnelCounts {
  inPipeline: number;
  /** Leads that reached each funnel stage (a lead at "responded" also counts for qualified and contacted). */
  reached: Record<FunnelStage, number>;
  /** Currently at partnership_secured / closed_lost. */
  won: number;
  lost: number;
}
export interface FunnelRates {
  /** Share of leads reaching a stage that had reached the previous one. null = nothing to divide by. */
  stepRates: { stage: FunnelStage; rate: number | null }[];
  /** qualified → partnership secured. */
  overallRate: number | null;
  /** won / (won + lost): of the partnerships that have ended, how many were won. */
  winRate: number | null;
}
const ratio = (n: number, d: number) => (d > 0 ? n / d : null);

/** Unknown is null, never 0%: an empty stage is not a 0% conversion rate. */
export function funnelRates(c: FunnelCounts): FunnelRates {
  return {
    stepRates: FUNNEL_STAGES.slice(1).map((stage, i) => ({ stage, rate: ratio(c.reached[stage], c.reached[FUNNEL_STAGES[i]]) })),
    overallRate: ratio(c.reached.partnership_secured, c.reached.qualified),
    winRate: ratio(c.won, c.won + c.lost),
  };
}
