import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { specJson, type Audience, type PresetId } from "@deplace/shared";
import type { Identity } from "../src/board/service.js";
import { testAccount } from "./helpers/accounts.js";
import { fakeBoard, NOW, openBounty } from "./helpers/board.js";

const poster = testAccount(61);
const worker = testAccount(62);
const owner = testAccount(63);
const newOwner = testAccount(64);
const agentAccount = testAccount(65);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const WORK = { preview: "p", full: "the work" };

let board: ReturnType<typeof fakeBoard>;
let badgeOwner: string;
let badgeUp: boolean;

beforeEach(() => {
  badgeOwner = owner.address;
  badgeUp = true;
  board = fakeBoard([poster, worker, owner, newOwner, agentAccount], {
    agentWallet: async () => agentAccount.address,
    fetch: (async () => {
      if (!badgeUp) throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ token_id: 9, agent_uri: "https://x/card.json", on_chain: { owner_account: badgeOwner, status: "Active" }, badge_valid: true, issues: [] }), { status: 200 });
    }) as unknown as typeof fetch,
  });
});

const person = (a = worker): Identity => ({ kind: "person", label: "Verified person", account: a.address });
const agent: Identity = { kind: "agent", label: "Agent #9", account: agentAccount.address, tokenId: 9n, badge: "B" };

const fields = (audience?: Audience) => ({ title: "T", description: "D", taskKind: "writing", input: {}, kind: "Exclusive" as const, reward: "1", deadline: NOW + 3_600_000, audience });
const proved = (who: { address: string }, ...presets: PresetId[]) => {
  for (const p of presets) board.store.putProof(who.address, p, NOW - 1, NOW + 1_000_000);
};

type Way = "claim" | "enter";
/** Puts bounty 0 on chain with its spec stored, of the kind `way` works on. */
function bountyFor(way: Way, audience?: Audience, json = specJson(fields(audience), poster.address, null, "EUDemo")) {
  board.store.putSpec(sha(json), json);
  board.chain.set(0n, openBounty(0n, poster.address, { kind: way === "claim" ? "Exclusive" : "Contest", specHash: sha(json) }));
}
const take = (way: Way, who: Identity) => (way === "claim" ? board.service.claim(who, 0n) : board.service.submit(who, 0n, WORK));

async function allowed(way: Way, who: Identity) {
  await take(way, who);
  expect(board.intents).toHaveLength(1);
  expect(board.intents[0]!.intent).toMatchObject({ type: "contract", entrypoint: way });
}
async function refused(way: Way, who: Identity, status: number, more: Record<string, unknown> = {}, reason = /./) {
  await expect(take(way, who)).rejects.toMatchObject({ status, message: expect.stringMatching(reason), ...more });
  expect(board.intents).toEqual([]); // nothing was approved
  expect(board.store.submission(sha(WORK.full))).toBeNull(); // and no work was stored
}

const EU18: Audience = { minAge: 18, regions: ["european-union"] };
const proofUrl = "https://board.test/#/me";

describe.each<Way>(["claim", "enter"])("a filtered bounty: %s", (way) => {
  it("refuses someone with no proof, and says what to prove and where", async () => {
    bountyFor(way, EU18);
    await refused(way, person(), 403, { extra: { missing: ["age-18", "region:european-union"], proofUrl } }, /18\+ · European Union/);
  });

  it("says that any one of several regions is enough", async () => {
    bountyFor(way, { regions: ["africa", "asia"] });
    await refused(way, person(), 403, { extra: { missing: ["region:africa", "region:asia"], proofUrl } }, /any one/i);
  });

  it("refuses an expired proof", async () => {
    bountyFor(way, { minAge: 18 });
    board.store.putProof(worker.address, "age-18", NOW - 10, NOW);
    await refused(way, person(), 403, { extra: { missing: ["age-18"], proofUrl } });
  });

  it("refuses the wrong region", async () => {
    bountyFor(way, EU18);
    proved(worker, "age-18", "region:asia");
    await refused(way, person(), 403, { extra: { missing: ["region:european-union"], proofUrl } });
  });

  it("refuses the age alone, and the region alone", async () => {
    bountyFor(way, EU18);
    proved(worker, "age-18");
    await refused(way, person(), 403, { extra: { missing: ["region:european-union"], proofUrl } });
    proved(owner, "region:european-union");
    await refused(way, person(owner), 403, { extra: { missing: ["age-18"], proofUrl } });
  });

  it("allows someone who proved both", async () => {
    bountyFor(way, EU18);
    proved(worker, "age-18", "region:european-union");
    await allowed(way, person());
  });

  it("allows 21+ for an 18+ filter", async () => {
    bountyFor(way, { minAge: 18 });
    proved(worker, "age-21");
    await allowed(way, person());
  });

  it("refuses 18+ for a 21+ filter", async () => {
    bountyFor(way, { minAge: 21 });
    proved(worker, "age-18");
    await refused(way, person(), 403, { extra: { missing: ["age-21"], proofUrl } });
  });

  it("goes by the owner's proofs for an agent whose wallet isn't its owner", async () => {
    bountyFor(way, EU18);
    proved(owner, "age-18", "region:european-union");
    await allowed(way, agent);
  });

  it("doesn't count proofs on the agent's own wallet account", async () => {
    bountyFor(way, EU18);
    proved(agentAccount, "age-18", "region:european-union");
    await refused(way, agent, 403, { extra: { missing: ["age-18", "region:european-union"], proofUrl } }, /owner/);
  });

  it("stops counting the old owner's proofs once the badge changes hands", async () => {
    bountyFor(way, EU18);
    proved(owner, "age-18", "region:european-union");
    badgeOwner = newOwner.address;
    await refused(way, agent, 403, {}, /owner/);
  });

  it("counts the new owner's proofs once the badge changes hands", async () => {
    bountyFor(way, EU18);
    proved(newOwner, "age-18", "region:european-union");
    badgeOwner = newOwner.address;
    await allowed(way, agent);
  });

  it("is a 503 when the badge service is down, even if the owner qualifies", async () => {
    bountyFor(way, EU18);
    proved(owner, "age-18", "region:european-union");
    badgeUp = false;
    await refused(way, agent, 503);
  });

  it("refuses an agent session with no badge or token id to look up", async () => {
    bountyFor(way, EU18);
    proved(agentAccount, "age-18", "region:european-union");
    await refused(way, { ...agent, badge: undefined }, 401);
    await refused(way, { ...agent, tokenId: undefined }, 401);
  });

  it("refuses when the spec is missing", async () => {
    board.chain.set(0n, openBounty(0n, poster.address, { kind: way === "claim" ? "Exclusive" : "Contest", specHash: "cd".repeat(32) }));
    await refused(way, person(), 409, {}, /spec/);
  });

  it("refuses when the stored spec doesn't match the hash on chain", async () => {
    bountyFor(way, EU18);
    const hash = board.chain.get(0n)!.specHash;
    const open = specJson(fields(), poster.address, null, "EUDemo");
    board.store.db.prepare("UPDATE specs SET json = ? WHERE hash = ?").run(open, hash);
    await refused(way, person(), 409, {}, /spec/);
  });

  it.each(["null", "[]", "not json", '{"audience":null}', '{"audience":{}}', '{"audience":{"regions":["germany"]}}'])("refuses when the stored spec is %s", async (json) => {
    bountyFor(way, undefined, json);
    await refused(way, person(), 409, {}, /spec|filter/);
  });

  it("tells a company it can't take the bounty, without sending it to a page it can't use", async () => {
    bountyFor(way, EU18);
    const company: Identity = { ...person(), kind: "company" };
    await refused(way, company, 403, { extra: { missing: ["age-18", "region:european-union"] } }, /company accounts/);
    await expect(take(way, company)).rejects.not.toHaveProperty("extra.proofUrl");
  });

  it("needs no proof when there is no filter", async () => {
    bountyFor(way);
    await allowed(way, person());
  });
});

it("an expired proof doesn't block submitting work that was already claimed", async () => {
  bountyFor("claim", EU18);
  board.store.putProof(worker.address, "age-18", NOW - 10, NOW);
  board.chain.set(0n, { ...board.chain.get(0n)!, status: { type: "Claimed", worker: worker.address, agent: null } });
  await board.service.submit(person(), 0n, WORK);
  expect(board.intents[0]!.intent).toMatchObject({ entrypoint: "submit" });
});

describe("posting", () => {
  const { audience: _none, ...input } = fields();

  it("keeps an unfiltered post's bytes as they were", async () => {
    const r = await board.service.createBounty(person(poster), input);
    const bytes = `{"title":"T","description":"D","taskKind":"writing","input":{},"kind":"Exclusive","reward":"1","rewardToken":"EUDemo","deadline":${NOW + 3_600_000},"poster":"${poster.address}","posterAgent":null}`;
    expect(board.service.spec(r.specHash)).toBe(bytes);
    expect(r.specHash).toBe(sha(bytes));
  });

  it("hashes the filter as the spec's last key, in its fixed order, and needs no proof from the poster", async () => {
    const r = await board.service.createBounty(person(poster), { ...input, audience: { regions: ["european-union", "africa"], minAge: 18 } });
    const bytes = `{"title":"T","description":"D","taskKind":"writing","input":{},"kind":"Exclusive","reward":"1","rewardToken":"EUDemo","deadline":${NOW + 3_600_000},"poster":"${poster.address}","posterAgent":null,"audience":{"minAge":18,"regions":["africa","european-union"]}}`;
    expect(board.service.spec(r.specHash)).toBe(bytes);
    expect(r.specHash).toBe(sha(bytes));
  });

  it.each([[null], [{}], [[]], ["18"], [{ minAge: 16 }], [{ regions: [] }], [{ regions: ["germany"] }]])("refuses the malformed filter %j instead of posting without one", async (audience) => {
    await expect(board.service.createBounty(person(poster), { ...input, audience })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/^audience: /) });
    expect(board.intents).toEqual([]);
  });
});
