import { describe, expect, it } from "vitest";
import { AUDIENCE_NOTICE, PRESET_IDS, REGIONS, REGION_IDS, audienceLabel, missingPresets, parseAudience } from "../src/audience.js";
import { specJson } from "../src/spec.js";

/** Every ISO 3166-1 alpha-2 code, kept apart from REGIONS so a code missing there is noticed. */
const ISO_3166_ALPHA_2 =
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW".split(
    " ",
  );

describe("parseAudience", () => {
  it("leaves out only a missing filter; every malformed one throws", () => {
    expect(parseAudience(undefined)).toBeUndefined();
    const malformed = [null, [], {}, "18", 18, { minAge: 16 }, { minAge: "18" }, { minAge: null }, { regions: [] }, { regions: "asia" }, { regions: ["germany"] }, { regions: ["toString"] }, { regions: ["asia", "asia"] }, { minAge: 18, x: 1 }];
    for (const bad of malformed) expect(() => parseAudience(bad), JSON.stringify(bad)).toThrow();
  });

  it("puts the keys and regions in one fixed order", () => {
    expect(JSON.stringify(parseAudience({ regions: ["european-union", "africa"], minAge: 18 }))).toBe('{"minAge":18,"regions":["africa","european-union"]}');
  });

  it("does not change the caller's list", () => {
    const regions = ["european-union", "africa"];
    parseAudience({ regions });
    expect(regions).toEqual(["european-union", "africa"]);
  });
});

describe("missingPresets", () => {
  it("needs the age and any one region", () => {
    const both = parseAudience({ minAge: 18, regions: ["africa", "asia"] })!;
    expect(missingPresets(both, new Set())).toEqual(["age-18", "region:africa", "region:asia"]);
    expect(missingPresets(both, new Set(["region:asia"]))).toEqual(["age-18"]);
    expect(missingPresets(both, new Set(["age-18", "region:oceania"]))).toEqual(["region:africa", "region:asia"]);
    expect(missingPresets(both, new Set(["age-18", "region:asia"]))).toEqual([]);
  });

  it("counts 21+ as 18+, but not the other way round", () => {
    expect(missingPresets({ minAge: 18 }, new Set(["age-21"]))).toEqual([]);
    expect(missingPresets({ minAge: 21 }, new Set(["age-18"]))).toEqual(["age-21"]);
  });
});

describe("regions", () => {
  it("puts every ISO country in exactly one region", () => {
    expect(ISO_3166_ALPHA_2).toHaveLength(249);
    const all = REGION_IDS.flatMap((r) => [...REGIONS[r].countries]);
    expect([...all].sort()).toEqual([...ISO_3166_ALPHA_2].sort());
  });

  it("keeps each region's countries sorted, as proofs return them, and between 2 and the 64 a wallet has proved", () => {
    for (const r of REGION_IDS) {
      const { countries } = REGIONS[r];
      expect([...countries], r).toEqual([...countries].sort());
      expect(countries.length, r).toBeGreaterThan(1);
      expect(countries.length, r).toBeLessThanOrEqual(64);
    }
  });

  it("offers two ages and the eight regions as presets", () => {
    expect(PRESET_IDS).toEqual(["age-18", "age-21", ...REGION_IDS.map((r) => `region:${r}`)]);
    expect(PRESET_IDS).toHaveLength(10);
  });
});

describe("what people read", () => {
  it("labels a filter", () => {
    expect(audienceLabel({ minAge: 18, regions: ["european-union"] })).toBe("18+ · European Union");
    expect(audienceLabel({ minAge: 21 })).toBe("21+");
    expect(audienceLabel({ regions: ["africa", "asia"] })).toBe("Africa or Asia");
  });

  it("says that taking a filtered bounty is public and permanent", () => {
    expect(AUDIENCE_NOTICE).toBe(
      "Taking this bounty publicly shows that this account, or the agent's owner, meets its age and region filter. The claim or entry stays on chain permanently.",
    );
  });
});

describe("specJson", () => {
  const spec = { title: " T ", description: "D", taskKind: "writing", input: {}, kind: "Exclusive" as const, reward: "1", deadline: 1_800_000_000_000 };
  const unfiltered =
    '{"title":"T","description":"D","taskKind":"writing","input":{},"kind":"Exclusive","reward":"1","rewardToken":"EUDemo","deadline":1800000000000,"poster":"P","posterAgent":null';

  it("keeps an unfiltered spec's bytes as they were", () => {
    expect(specJson(spec, "P", null, "EUDemo")).toBe(`${unfiltered}}`);
    expect(specJson({ ...spec, audience: undefined }, "P", null, "EUDemo")).toBe(`${unfiltered}}`);
  });

  it("adds the filter last, in its fixed order", () => {
    const expected = `${unfiltered},"audience":{"minAge":18,"regions":["africa","european-union"]}}`;
    expect(specJson({ ...spec, audience: { regions: ["european-union", "africa"], minAge: 18 } }, "P", null, "EUDemo")).toBe(expected);
  });
});
