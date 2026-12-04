import type { Effort } from './effort';
import type { JevResult } from './jev';
import type { TaskType } from './questions';

/**
 * Jev result plus the fields the validating client adds. Without `signals`
 * every present answer counts as valid; the validating client omits
 * missing/invalid answers instead.
 */
export type JevResponse = JevResult & {
  /** per-question evidence quality; undefined means an older client */
  signals?: Record<string, 'valid' | 'missing' | 'invalid'>;
  /** circuit breaker open → Jev unavailable for this call */
  circuitOpen?: boolean;
};

export interface TaskProfile {
  taskType: TaskType;
  typeConfidence: number;
  /**
   * 0..1 probability that the request needs new reasoning (derive, design,
   * weigh a trade-off, diagnose, judge a claim). Journal records written
   * before task.v3 carry difficulty/stakes instead and no deep.
   */
  deep: number;
  source: 'jev' | 'heuristic';
}

/**
 * What the follow-up (same-task) question saw on a new prompt. Numbers only:
 * it is journaled, so it must never carry text.
 */
export interface FollowUpRecord {
  /** Jev's probability that the message carries on the previous turn's task; absent when unavailable */
  continues?: number;
  error?: string;
  latencyMs: number;
}

export interface EffortDecision {
  /** task: a turn's start level; step: a later request's level under a /effort pin */
  kind: 'task' | 'step';
  effort: Effort;
  previous: Effort | null;
  changed: boolean;
  reasons: string[];
  /** 'local' = decided without asking Jev (a continuation, a ladder step); 'fixed' = the main loop's JEV_MAIN_EFFORT */
  source: 'jev' | 'heuristic' | 'pinned' | 'local' | 'fixed';
  jevLatencyMs: number;
  jevError?: string;
  /** which Jev service answered (or failed) */
  jevProvider?: string;
  /** what Jev read: the conversation's message count, and the input tokens OpenAI counted and read from its cache */
  jevUsage?: { messages: number; inputTokens: number; cachedTokens: number };
  profile?: TaskProfile;
  policyVersion?: string;
  /** versions of the Jev question sets this decision could draw on */
  questionVersions?: { task?: string; followup?: string };
  /** present on a task decision when the follow-up signal was asked */
  followUp?: FollowUpRecord;
  /** the start level exploration moved, and the level the policy chose */
  explore?: { p: number; from: Effort; to: Effort };
  /** a repeat check failure from the previous turn (a subagent's previous run) raised this start */
  carry?: { from: Effort; to: Effort; checks: number };
}
