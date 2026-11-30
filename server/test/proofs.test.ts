import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { PRESET_IDS, REGIONS, type PresetId } from "@deplace/shared";
import { InvalidPresentation, ProofDesk, type CheckedPresentation } from "../src/identity/proofs.js";
import { BoardStore } from "../src/store/db.js";
import { lookupOf, testAccount } from "./helpers/accounts.js";

const alice = testAccount(51, 0);
const bob = testAccount(52, 0);
const START = 1_800_000_000_000; // January 2027
const PRESENTATION = '{"made":"up"}';

let now: number;
let store: BoardStore;
let desk: ProofDesk;
let checks: string[];
/** What the desk told the chain adapter to expect, per check. */
let expected: unknown[];
/** What the chain adapter says about the presentation, given the challenge it was asked about. */
let answer: () => CheckedPresentation | Promise<CheckedPresentation>;
let issuers: () => Promise<number[]>;

beforeEach(() => {
  now = START;
  store = new BoardStore(join(mkdtempSync(join(tmpdir(), "proofs-")), "b.db"));
  checks = [];
  expected = [];
  answer = () => {
    throw new Error("the test set no answer");
  };
  issuers = async () => [0, 1];
  desk = new ProofDesk({
    chain: {
      personalIssuers: () => issuers(),
      check: async (json, want) => {
        checks.push(json);
        expected.push(want);
        return answer();
      },
    },
    accounts: lookupOf(alice, bob),
    store,
    now: () => now,
  });
});

type Credential = CheckedPresentation["credentials"][number];

/** Asks for `preset` as `who`, and has the chain return a good proof of it, changed by `over`. */
async function asked(preset: PresetId, over: { challenge?: string; credential?: Partial<Credential>; credentials?: Credential[] } = {}, who = alice) {
  const c = await desk.challenge(who.address, preset);
  const good: Credential = { credId: who.credId, issuer: 0, network: "testnet", kind: "account", active: true, statement: c.statements[0]!.statement, ...over.credential };
  answer = () => ({ challenge: over.challenge ?? c.challenge, credentials: over.credentials ?? [good] });
  return { ...c, good };
}

const refused = async (p: Promise<unknown>, status: number, reason: RegExp) => {
  await expect(p).rejects.toMatchObject({ status, message: expect.stringMatching(reason) });
  for (const who of [alice, bob]) expect(store.proofs(who.address)).toEqual([]);
};

describe("asking for a proof", () => {
  it("asks for one statement per preset, and every set it asks about is sorted", async () => {
    for (const preset of PRESET_IDS) {
      const { challenge, statements } = await desk.challenge(alice.address, preset);
      expect(challenge).toMatch(/^[0-9a-f]{64}$/);
      expect(statements).toHaveLength(1);
      expect(statements[0]!.idQualifier).toEqual({ type: "cred", issuers: [0, 1] });
      const atoms = statements[0]!.statement as unknown as { type: string; attributeTag: string; set?: string[] }[];
      expect(atoms).toHaveLength(1);
      if (preset.startsWith("region:")) {
        const set = atoms[0]!.set!;
        expect(atoms[0]).toMatchObject({ type: "AttributeInSet", attributeTag: "countryOfResidence" });
        expect(set).toEqual([...set].sort());
      } else {
        expect(atoms[0]).toMatchObject({ type: "AttributeInRange", attributeTag: "dob" });
      }
    }
    const eu = await desk.challenge(alice.address, "region:european-union");
    expect((eu.statements[0]!.statement[0] as unknown as { set: string[] }).set).toEqual([...REGIONS["european-union"].countries]);
  });

  it("refuses an unknown preset", async () => {
    for (const bad of ["age-16", "region:germany", "toString", null, undefined, 18]) {
      await refused(desk.challenge(alice.address, bad), 400, /preset/);
    }
  });

  it("a chain error while asking is a 503", async () => {
    issuers = async () => {
      throw Object.assign(new Error("node down"), { code: "UNAVAILABLE" });
    };
    await refused(desk.challenge(alice.address, "age-18"), 503, /try again/);
  });

  it("keeps only an account's newest 10 open challenges", async () => {
    const first = await asked("age-18");
    for (let i = 0; i < 10; i++) await desk.challenge(alice.address, "age-21");
    await refused(desk.prove(alice.address, first.challenge, PRESENTATION), 401, /challenge/);
  });
});

describe("checking a proof", () => {
  it("accepts the issued statement and stores only the preset and dates", async () => {
    const c = await asked("age-18");
    const expiresAt = new Date(2030, 11).getTime(); // the credential's validTo, 203012
    await expect(desk.prove(alice.address, c.challenge, PRESENTATION)).resolves.toEqual({ preset: "age-18", expiresAt });
    expect(checks).toEqual([PRESENTATION]);
    expect(store.db.prepare("SELECT * FROM proofs").all().map((r) => ({ ...r }))).toEqual([
      { account: alice.address, preset: "age-18", proved_at: START, expires_at: expiresAt },
    ]);
    expect([...desk.valid(alice.address)]).toEqual(["age-18"]);
    expect([...desk.valid(bob.address)]).toEqual([]);
  });

  it("compares statements by value, whatever the key order", async () => {
    const c = await asked("age-18");
    const reversed = c.statements[0]!.statement.map((a) => Object.fromEntries(Object.entries(a).reverse()));
    answer = () => ({ challenge: c.challenge, credentials: [{ ...c.good, statement: reversed }] });
    await expect(desk.prove(alice.address, c.challenge, PRESENTATION)).resolves.toMatchObject({ preset: "age-18" });
  });

  it("refuses another account's credential", async () => {
    const c = await asked("age-18", { credential: { credId: bob.credId } });
    await refused(desk.prove(alice.address, c.challenge, PRESENTATION), 400, /account you signed in with/);
  });

  it("refuses another account's challenge without using it up", async () => {
    const c = await asked("age-18");
    await refused(desk.prove(bob.address, c.challenge, PRESENTATION), 401, /challenge/);
    expect(checks).toEqual([]);
    await expect(desk.prove(alice.address, c.challenge, PRESENTATION)).resolves.toMatchObject({ preset: "age-18" });
  });

  it("refuses a reused challenge, also after a failed proof", async () => {
    const c = await asked("age-18", { credential: { active: false } });
    await refused(desk.prove(alice.address, c.challenge, PRESENTATION), 400, /expired|active/);
    answer = () => ({ challenge: c.challenge, credentials: [{ ...c.good, active: true }] });
    await refused(desk.prove(alice.address, c.challenge, PRESENTATION), 401, /challenge/);
    expect(checks).toHaveLength(1);
  });

  it("refuses a challenge after 5 minutes", async () => {
    const c = await asked("age-18");
    now += 5 * 60_000 + 1;
    await refused(desk.prove(alice.address, c.challenge, PRESENTATION), 401, /challenge/);
    expect(checks).toEqual([]);
  });

  it("refuses a different statement: 18+ sent for 21+", async () => {
    const age18 = await desk.challenge(alice.address, "age-18");
    const c = await asked("age-21", { credential: { statement: age18.statements[0]!.statement } });
    await refused(desk.prove(alice.address, c.challenge, PRESENTATION), 400, /statement/);
  });

  it("refuses the wrong returned challenge", async () => {
    const c = await asked("age-18", { challenge: "00".repeat(32) });
    await refused(desk.prove(alice.address, c.challenge, PRESENTATION), 400, /challenge/);
  });

  it("refuses mainnet", async () => {
    const c = await asked("age-18", { credential: { network: "mainnet" } });
    await refused(desk.prove(alice.address, c.challenge, PRESENTATION), 400, /testnet/);
  });

  it("refuses an inactive credential", async () => {
    const c = await asked("age-18", { credential: { active: false } });
    await refused(desk.prove(alice.address, c.challenge, PRESENTATION), 400, /expired|active/);
  });

  it("refuses an issuer that was not asked for", async () => {
    const c = await asked("age-18", { credential: { issuer: 4 } });
    await refused(desk.prove(alice.address, c.challenge, PRESENTATION), 400, /identity provider/);
  });

  it("refuses the account's own identity provider when the board didn't ask for it", async () => {
    issuers = async () => [1];
    const c = await asked("age-18", { credential: { issuer: 0 } }); // as on chain
    await refused(desk.prove(alice.address, c.challenge, PRESENTATION), 400, /identity provider/);
  });

  it("goes by the issuer on chain, not the one the proof names", async () => {
    issuers = async () => [1];
    const c = await asked("age-18", { credential: { issuer: 1 } }); // the chain says 0
    await refused(desk.prove(alice.address, c.challenge, PRESENTATION), 400, /identity provider/);
  });

  it("refuses a Web3 ID credential", async () => {
    const c = await asked("age-18", { credential: { kind: "web3" } });
    await refused(desk.prove(alice.address, c.challenge, PRESENTATION), 400, /one account/);
  });

  it("refuses zero and two credentials", async () => {
    const none = await asked("age-18", { credentials: [] });
    await refused(desk.prove(alice.address, none.challenge, PRESENTATION), 400, /one account/);
    const two = await asked("age-18");
    answer = () => ({ challenge: two.challenge, credentials: [two.good, two.good] });
    await refused(desk.prove(alice.address, two.challenge, PRESENTATION), 400, /one account/);
  });

  it("refuses a proof that does not verify", async () => {
    const c = await asked("age-18");
    answer = () => {
      throw new InvalidPresentation();
    };
    await refused(desk.prove(alice.address, c.challenge, PRESENTATION), 400, /did not verify/);
  });

  it("tells the chain check which challenge and statement to expect, so it can refuse others before the slow part", async () => {
    const c = await asked("region:africa");
    await desk.prove(alice.address, c.challenge, PRESENTATION);
    expect(expected).toEqual([{ challenge: c.challenge, statement: JSON.parse(JSON.stringify(c.statements[0]!.statement)) }]);
  });

  it.each([
    ["challenge", /another challenge/],
    ["statement", /another statement/],
  ] as const)("says so when the chain check refuses the claimed %s", async (reason, message) => {
    const c = await asked("age-18");
    answer = () => {
      throw new InvalidPresentation(reason);
    };
    await refused(desk.prove(alice.address, c.challenge, PRESENTATION), 400, message);
  });

  it("counts only the account's first credential: another may be a different person's", async () => {
    const joint = testAccount(53, 0);
    const second = structuredClone((joint.info.accountCredentials as unknown as Record<number, { value: { contents: { credId: string } } }>)[0]!);
    second.value.contents.credId = "ee".repeat(48);
    (joint.info.accountCredentials as unknown as Record<number, unknown>)[1] = second;
    desk = new ProofDesk({ chain: { personalIssuers: async () => [0], check: async () => answer() }, accounts: lookupOf(joint), store, now: () => now });
    const other = await asked("region:asia", { credential: { credId: "ee".repeat(48) } }, joint);
    await expect(desk.prove(joint.address, other.challenge, PRESENTATION)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/first identity/) });
    expect(store.proofs(joint.address)).toEqual([]);
    const first = await asked("region:asia", {}, joint);
    await expect(desk.prove(joint.address, first.challenge, PRESENTATION)).resolves.toMatchObject({ preset: "region:asia" });
  });

  it("refuses malformed input without using the challenge up", async () => {
    const c = await asked("age-18");
    for (const bad of [undefined, null, {}, 5, ""]) await refused(desk.prove(alice.address, c.challenge, bad), 400, /presentation/);
    for (const bad of [undefined, null, {}, 5]) await refused(desk.prove(alice.address, bad, PRESENTATION), 400, /challenge/);
    expect(checks).toEqual([]);
    await expect(desk.prove(alice.address, c.challenge, PRESENTATION)).resolves.toMatchObject({ preset: "age-18" });
  });

  it("a chain error is a 503 and stores nothing", async () => {
    const c = await asked("age-18");
    answer = () => {
      throw new Error("something unexpected");
    };
    await refused(desk.prove(alice.address, c.challenge, PRESENTATION), 503, /try again/);
  });

  it("a failed account lookup is a 503 and stores nothing", async () => {
    const failing = new ProofDesk({
      chain: { personalIssuers: async () => [0], check: async () => answer() },
      accounts: async () => {
        throw new Error("node down");
      },
      store,
      now: () => now,
    });
    const c = await failing.challenge(alice.address, "age-18");
    answer = () => ({ challenge: c.challenge, credentials: [{ credId: alice.credId, issuer: 0, network: "testnet", kind: "account", active: true, statement: c.statements[0]!.statement }] });
    await refused(failing.prove(alice.address, c.challenge, PRESENTATION), 503, /try again/);
  });

  it("refuses a credential whose own expiry has passed", async () => {
    now = new Date(2031, 0).getTime();
    const c = await asked("age-18");
    await refused(desk.prove(alice.address, c.challenge, PRESENTATION), 400, /expired/);
  });

  it("two requests with one challenge call check once", async () => {
    const c = await asked("age-18");
    const results = await Promise.allSettled([desk.prove(alice.address, c.challenge, PRESENTATION), desk.prove(alice.address, c.challenge, PRESENTATION)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(checks).toHaveLength(1);
  });

  it("checks at most 20 proofs per account an hour, because each check holds up the board", async () => {
    for (let i = 0; i < 20; i++) {
      const c = await asked("age-18", { credential: { active: false } });
      await refused(desk.prove(alice.address, c.challenge, PRESENTATION), 400, /expired|active/);
    }
    const c = await asked("age-18");
    await expect(desk.prove(alice.address, c.challenge, PRESENTATION)).rejects.toMatchObject({ status: 429, extra: { retryAfter: 3600 } });
    expect(checks).toHaveLength(20);

    const other = await asked("age-18", {}, bob);
    await expect(desk.prove(bob.address, other.challenge, PRESENTATION)).resolves.toMatchObject({ preset: "age-18" });

    now += 60 * 60_000 + 1;
    const later = await asked("age-18");
    await expect(desk.prove(alice.address, later.challenge, PRESENTATION)).resolves.toMatchObject({ preset: "age-18" });
  });
});

describe("expired proofs", () => {
  it("are deleted, for people who never come back too, and others are kept", () => {
    store.putProof(alice.address, "age-18", START - 10, START);
    store.putProof(bob.address, "region:asia", START - 10, START + 1);
    desk.forgetExpired();
    expect(store.db.prepare("SELECT account, preset FROM proofs").all().map((r) => ({ ...r }))).toEqual([{ account: bob.address, preset: "region:asia" }]);
    now = START + 1;
    desk.forgetExpired();
    expect(store.db.prepare("SELECT count(*) AS n FROM proofs").get()).toMatchObject({ n: 0 });
  });
});

describe("valid", () => {
  it("leaves out expired proofs", async () => {
    store.putProof(alice.address, "age-18", START, START + 1);
    store.putProof(alice.address, "region:africa", START, START + 1_000);
    expect([...desk.valid(alice.address)].sort()).toEqual(["age-18", "region:africa"]);
    now = START + 1;
    expect([...desk.valid(alice.address)]).toEqual(["region:africa"]);
  });
});
