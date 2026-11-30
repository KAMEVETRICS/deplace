import { parseAudience, type Audience } from "./audience.js";
import type { BountyKind } from "./types.js";

/** What a poster asks for; the board adds the reward token, the poster and the poster's agent. */
export interface SpecFields {
  title: string;
  description: string;
  taskKind: string;
  input: Record<string, unknown>;
  kind: BountyKind;
  /** Decimal amount of the reward token, as the poster wrote it, e.g. "1" or "0.5". */
  reward: string;
  /** Unix ms. */
  deadline: number;
  /** Who may take it; left out when anyone may. */
  audience?: Audience;
}

/**
 * The exact bytes whose SHA-256 goes on chain as a bounty's spec hash, so the key order is
 * fixed. The filter comes last and is left out when there is none, which keeps an unfiltered
 * spec's bytes as they were before filters existed.
 */
export function specJson(s: SpecFields, poster: string, posterAgent: bigint | null, rewardToken: string): string {
  const audience = parseAudience(s.audience);
  return JSON.stringify({
    title: s.title.trim(),
    description: s.description,
    taskKind: s.taskKind,
    input: s.input,
    kind: s.kind,
    reward: s.reward,
    rewardToken,
    deadline: s.deadline,
    poster,
    posterAgent: posterAgent?.toString() ?? null,
    ...(audience ? { audience } : {}),
  });
}
