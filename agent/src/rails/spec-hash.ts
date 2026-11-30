import { createHash } from "node:crypto";
import { specJson, type SpecFields } from "@deplace/shared";

export type { SpecFields };

/**
 * The spec hash the board commits to on chain for a post: the SHA-256 of `specJson`, which the
 * board uses too. The agent computes it itself, so a board cannot post other text, or another
 * filter, under the agent's name.
 */
export function specHashFor(s: SpecFields, poster: string, posterAgent: bigint | null, rewardToken: string): string {
  return createHash("sha256").update(specJson(s, poster, posterAgent, rewardToken)).digest("hex");
}
