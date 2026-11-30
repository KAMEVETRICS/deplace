import { REGIONS, type PresetId, type RegionId } from "@deplace/shared/audience";

/** What a proved preset says, in words. */
export function presetLabel(p: PresetId): string {
  if (p === "age-18") return "18+";
  if (p === "age-21") return "21+";
  return `Lives in ${REGIONS[p.slice("region:".length) as RegionId].label}`;
}
