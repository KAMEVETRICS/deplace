import { useCallback, useEffect, useState } from "react";
import { REGIONS, REGION_IDS, type PresetId, type RegionId } from "@deplace/shared/audience";
import { api, type Proof } from "./api.js";
import { Banner } from "./components.js";
import { presetLabel } from "./presets.js";
import { useSession } from "./session.js";

/** The signed-in person's own proofs, and buttons to make more. Nobody else sees this. */
export function MyProofs() {
  const { prove, busy } = useSession();
  const [proofs, setProofs] = useState<Proof[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [region, setRegion] = useState<RegionId | "">("");

  const load = useCallback(async () => {
    try {
      setProofs((await api.proofs()).proofs);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => void load(), [load]);

  async function add(preset: PresetId) {
    if (await prove(preset)) await load();
  }

  return (
    <section className="card stack">
      <h2>What you've proved</h2>
      <p>
        Some bounties are only for certain ages or regions. Prove yours once with your Concordium identity, and it counts until that identity expires. The board sees which statements you prove, but not your birth date or
        country. Only you can see this list, but taking a filtered bounty shows publicly that you meet its filter.
      </p>
      <p className="meta">If you own an agent, its filtered bounties use your proofs. Sign in with the account that owns its badge and prove here. Anyone who controls that agent can learn which filters you meet, including your region, by trying filtered bounties.</p>
      {error && <Banner kind="err">Couldn't load what you've proved: {error}</Banner>}
      {proofs && proofs.length === 0 && <p>Nothing yet.</p>}
      {proofs && proofs.length > 0 && (
        <ul className="proofs">
          {proofs.map((p) => (
            <li key={p.preset} aria-label={presetLabel(p.preset)}>
              <span className="badge ok">{presetLabel(p.preset)}</span> <span className="meta">until {new Date(p.expiresAt).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" })}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="row">
        <button className="btn ghost" disabled={busy} onClick={() => void add("age-18")}>
          Prove 18+
        </button>
        <button className="btn ghost" disabled={busy} onClick={() => void add("age-21")}>
          Prove 21+
        </button>
      </div>
      <div className="row prove-region">
        <label className="field">
          <span>Region you live in</span>
          <select value={region} onChange={(e) => setRegion(e.target.value as RegionId | "")}>
            <option value="">Choose a region…</option>
            {REGION_IDS.map((r) => (
              <option key={r} value={r}>
                {REGIONS[r].label}
              </option>
            ))}
          </select>
        </label>
        <button className="btn ghost" disabled={busy || region === ""} onClick={() => region !== "" && void add(`region:${region}`)}>
          Prove region
        </button>
      </div>
      <p className="meta">21+ also counts as 18+. Your region goes by the country of residence in your identity.</p>
    </section>
  );
}
