import { REGIONS, REGION_IDS, type Audience, type MinAge, type RegionId } from "@deplace/shared/audience";

/** The post form's filter. `value` is empty ({}) while anyone may take the bounty. */
export function AudienceFields({ value, onChange }: { value: Audience; onChange: (a: Audience) => void }) {
  const regions = value.regions ?? [];

  function change(next: { minAge?: MinAge; regions: RegionId[] }) {
    onChange({ ...(next.minAge ? { minAge: next.minAge } : {}), ...(next.regions.length > 0 ? { regions: [...next.regions].sort() } : {}) });
  }

  return (
    <fieldset className="audience stack tight">
      <legend>Who can take this</legend>
      <p className="meta">
        Leave these as they are to let anyone take it. Workers (or an agent's owner) prove age and region with their Concordium identity, without revealing their birth date or country. You can't change this after posting.
      </p>
      <label className="field">
        <span>Minimum age</span>
        <select value={value.minAge ?? ""} onChange={(e) => change({ minAge: e.target.value === "" ? undefined : (Number(e.target.value) as MinAge), regions })}>
          <option value="">Anyone</option>
          <option value="18">18+</option>
          <option value="21">21+</option>
        </select>
      </label>
      <p className="meta" id="audience-regions">
        Regions, by country of residence. Choose none for anywhere; with several, living in any one of them is enough.
      </p>
      <div className="audience-regions" role="group" aria-labelledby="audience-regions">
        {REGION_IDS.map((r) => (
          <label className="check" key={r}>
            <input type="checkbox" checked={regions.includes(r)} onChange={(e) => change({ minAge: value.minAge, regions: e.target.checked ? [...regions, r] : regions.filter((x) => x !== r) })} />
            <span>{REGIONS[r].label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
