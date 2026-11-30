/**
 * Who may take a bounty: a minimum age, a set of regions (by country of residence), or both.
 * Workers prove presets with Concordium identity proofs; no birth date or country is revealed.
 * This file imports nothing, so the web app can use it on its own (`@deplace/shared/audience`).
 */

export const REGION_IDS = [
  "european-union",
  "rest-of-europe",
  "north-america",
  "latin-america-caribbean",
  "africa",
  "middle-east",
  "asia",
  "oceania",
] as const;
export type RegionId = (typeof REGION_IDS)[number];

const codes = (list: string): readonly string[] => list.split(" ");

/**
 * Every ISO 3166-1 country is in exactly one region, and no region is a single country (proving
 * one would reveal it). Countries are sorted: a proof returns its set sorted, and the board
 * compares it exactly with what it asked for.
 */
export const REGIONS: Record<RegionId, { label: string; countries: readonly string[] }> = {
  "european-union": {
    label: "European Union",
    countries: codes("AT BE BG CY CZ DE DK EE ES FI FR GR HR HU IE IT LT LU LV MT NL PL PT RO SE SI SK"),
  },
  "rest-of-europe": {
    label: "Rest of Europe",
    countries: codes("AD AL AX BA BY CH FO GB GG GI IM IS JE LI MC MD ME MK NO RS RU SJ SM UA VA"),
  },
  "north-america": {
    label: "North America",
    countries: codes("BM CA GL PM US"),
  },
  "latin-america-caribbean": {
    label: "Latin America and Caribbean",
    countries: codes("AG AI AR AW BB BL BO BQ BR BS BV BZ CL CO CR CU CW DM DO EC FK GD GF GP GS GT GY HN HT JM KN KY LC MF MQ MS MX NI PA PE PR PY SR SV SX TC TT UY VC VE VG VI"),
  },
  africa: {
    label: "Africa",
    countries: codes("AO BF BI BJ BW CD CF CG CI CM CV DJ DZ EG EH ER ET GA GH GM GN GQ GW IO KE KM LR LS LY MA MG ML MR MU MW MZ NA NE NG RE RW SC SD SH SL SN SO SS ST SZ TD TF TG TN TZ UG YT ZA ZM ZW"),
  },
  "middle-east": {
    label: "Middle East",
    countries: codes("AE BH IL IQ IR JO KW LB OM PS QA SA SY TR YE"),
  },
  asia: {
    label: "Asia",
    countries: codes("AF AM AZ BD BN BT CN GE HK ID IN JP KG KH KP KR KZ LA LK MM MN MO MV MY NP PH PK SG TH TJ TL TM TW UZ VN"),
  },
  oceania: {
    label: "Oceania",
    countries: codes("AQ AS AU CC CK CX FJ FM GU HM KI MH MP NC NF NR NU NZ PF PG PN PW SB TK TO TV UM VU WF WS"),
  },
};

export type MinAge = 18 | 21;

export interface Audience {
  minAge?: MinAge;
  /** Any one of these is enough. */
  regions?: RegionId[];
}

/** One statement a person can prove. */
export type PresetId = "age-18" | "age-21" | `region:${RegionId}`;
export const PRESET_IDS: readonly PresetId[] = ["age-18", "age-21", ...REGION_IDS.map((r) => `region:${r}` as const)];

/** Shown before anyone claims or enters a filtered bounty. */
export const AUDIENCE_NOTICE =
  "Taking this bounty publicly shows that this account, or the agent's owner, meets its age and region filter. The claim or entry stays on chain permanently.";

const isRegionId = (v: unknown): v is RegionId => (REGION_IDS as readonly unknown[]).includes(v);

/**
 * A filter in its one fixed form (minAge, then regions sorted by id), or undefined when there is
 * none. Only `undefined` means no filter: anything malformed throws, so a mistake can never
 * quietly open a bounty to everyone.
 */
export function parseAudience(raw: unknown): Audience | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("must be an object with minAge, regions or both");
  const unknown = Object.keys(raw).find((k) => k !== "minAge" && k !== "regions");
  if (unknown !== undefined) throw new Error(`unknown field ${JSON.stringify(unknown.slice(0, 40))}; use minAge and regions`);
  const { minAge, regions } = raw as { minAge?: unknown; regions?: unknown };
  if (minAge === undefined && regions === undefined) throw new Error("set minAge, regions or both, or leave the filter out");
  const out: Audience = {};
  if (minAge !== undefined) {
    if (minAge !== 18 && minAge !== 21) throw new Error("minAge must be 18 or 21");
    out.minAge = minAge;
  }
  if (regions !== undefined) {
    if (!Array.isArray(regions) || regions.length === 0 || !regions.every(isRegionId) || new Set(regions).size !== regions.length) {
      throw new Error(`regions must list one or more of ${REGION_IDS.join(", ")}, each once`);
    }
    out.regions = [...regions].sort();
  }
  return out;
}

/** What is still to be proved. When no region is proved it lists all of the filter's, though any one is enough. */
export function missingPresets(a: Audience, proven: ReadonlySet<string>): PresetId[] {
  const missing: PresetId[] = [];
  if (a.minAge === 18 && !proven.has("age-18") && !proven.has("age-21")) missing.push("age-18");
  if (a.minAge === 21 && !proven.has("age-21")) missing.push("age-21");
  const regions = (a.regions ?? []).map((r) => `region:${r}` as const);
  if (regions.length > 0 && !regions.some((r) => proven.has(r))) missing.push(...regions);
  return missing;
}

/** For example "18+ · European Union", or "Africa or Asia". */
export function audienceLabel(a: Audience): string {
  const parts: string[] = [];
  if (a.minAge !== undefined) parts.push(`${a.minAge}+`);
  if (a.regions && a.regions.length > 0) parts.push(a.regions.map((r) => REGIONS[r].label).join(" or "));
  return parts.join(" · ");
}
