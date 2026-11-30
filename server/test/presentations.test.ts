import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { CredentialRegistrationId, getVerifiablePresentation, type ConcordiumGRPCClient } from "@concordium/web-sdk";
import { REGION_IDS, REGIONS } from "@deplace/shared";
import { MAX_PRESENTATION_BYTES, chainPresentations } from "../src/chain/presentations.js";
import { InvalidPresentation } from "../src/identity/proofs.js";

// The board's real verifier, run on real zero-knowledge proofs of a made-up identity (it belongs
// to nobody), with a stand-in for the node.
const identity = JSON.parse(readFileSync(new URL("./fixtures/made-up-identity.json", import.meta.url), "utf8"));
const CRED = `c0${"00".repeat(47)}`;
const CHALLENGE = "ab".repeat(32);
const AGE_18 = [{ type: "AttributeInRange", attributeTag: "dob", lower: "18000101", upper: "20081201" }];
const inSet = (set: readonly string[]) => [{ type: "AttributeInSet", attributeTag: "countryOfResidence", set: [...set] }];
const ASKED = { challenge: CHALLENGE, statement: AGE_18 };

function prove(statement: unknown[] = AGE_18, o: { network?: string; issuer?: number } = {}): string {
  return getVerifiablePresentation({
    request: { challenge: CHALLENGE, credentialStatements: [{ id: `did:ccd:${o.network ?? "testnet"}:cred:${CRED}`, statement }] },
    globalContext: identity.params,
    commitmentInputs: [{ type: "account", issuer: o.issuer ?? 0, values: identity.values, randomness: identity.randomness }],
  } as never).toString();
}
const age18 = prove();

/** Every question the stand-in node was asked. */
let asked: string[];
let node: { now: Date; issuer: number; type: string; getAccountInfo?: () => Promise<unknown> };
beforeEach(() => {
  asked = [];
  node = { now: new Date("2027-01-15T00:00:00Z"), issuer: 0, type: "normal" };
});
const chain = chainPresentations({
  getCryptographicParameters: async () => (asked.push("params"), identity.params),
  getAccountInfo: async (id: CredentialRegistrationId.Type) => {
    asked.push("account");
    if (node.getAccountInfo) return node.getAccountInfo();
    if (id.credId !== CRED) throw Object.assign(new Error("no such account"), { code: "NOT_FOUND" });
    const contents = { credId: CRED, regId: CRED, ipIdentity: node.issuer, policy: { createdAt: "202601", validTo: "203012" }, commitments: { cmmAttributes: identity.commitments } };
    return { accountAddress: "made-up", accountCredentials: { 0: { value: { type: node.type, contents } } } };
  },
  getBlockInfo: async () => ({ blockSlotTime: node.now }),
} as unknown as ConcordiumGRPCClient);

/** The presentation with a change made to its JSON. */
function changed(edit: (p: any) => void, json = age18): string {
  const p = JSON.parse(json);
  edit(p);
  return JSON.stringify(p);
}
const bad = (json: string, reason: InvalidPresentation["reason"] = "proof") => expect(chain.check(json, ASKED)).rejects.toMatchObject({ name: "InvalidPresentation", reason });

describe("a real proof", () => {
  it("is accepted, and described from what was verified", async () => {
    expect(await chain.check(age18, ASKED)).toEqual({
      challenge: CHALLENGE,
      credentials: [{ network: "testnet", credId: CRED, issuer: 0, kind: "account", active: true, statement: AGE_18 }],
    });
  });

  it("of a region is accepted too", async () => {
    const statement = inSet(REGIONS["european-union"].countries);
    const r = await chain.check(prove(statement), { challenge: CHALLENGE, statement });
    expect(r.credentials[0]!.statement).toEqual(statement);
  });

  it("is refused once any part of its proof is altered", async () => {
    await bad(
      changed((p) => {
        const s = p.verifiableCredential[0].credentialSubject.proof.proofValue[0];
        const at = s.proof.length >> 1;
        s.proof = s.proof.slice(0, at) + (s.proof[at] === "0" ? "1" : "0") + s.proof.slice(at + 1);
      }),
    );
    expect(asked).toContain("params"); // it got as far as being verified
  });

  it("is refused when its claimed challenge or statement was swapped for the one asked for", async () => {
    const other = { challenge: "cd".repeat(32), statement: AGE_18 };
    await expect(chain.check(changed((p) => (p.presentationContext = other.challenge)), other)).rejects.toMatchObject({ reason: "proof" });
    const older = [{ ...AGE_18[0], upper: "20051201" }];
    await expect(chain.check(changed((p) => (p.verifiableCredential[0].credentialSubject.statement = older)), { challenge: CHALLENGE, statement: older })).rejects.toMatchObject({ reason: "proof" });
  });

  it("reports an expired or not yet valid identity as inactive", async () => {
    for (const now of ["2031-01-15T00:00:00Z", "2025-12-15T00:00:00Z"]) {
      node.now = new Date(now);
      expect((await chain.check(age18, ASKED)).credentials[0]!.active, now).toBe(false);
    }
  });

  it("is refused on another network", () => bad(prove(AGE_18, { network: "mainnet" })));

  it("is refused when it names another issuer than the chain", async () => {
    node.issuer = 1;
    await bad(age18);
  });

  it("is refused for an initial credential, which can't be used", async () => {
    node.type = "initial";
    await bad(age18);
  });

  it("is refused for a credential that isn't on chain", () => bad(age18.replaceAll(CRED, `c1${"00".repeat(47)}`)));
});

describe("work that is never started", () => {
  it("doesn't touch the node or verify a proof for another challenge", async () => {
    await bad(
      changed((p) => (p.presentationContext = "cd".repeat(32))),
      "challenge",
    );
    expect(asked).toEqual([]);
  });

  it("doesn't touch the node or verify other, or more, statements than were asked for", async () => {
    for (const statement of [[], [...AGE_18, ...AGE_18], [{ ...AGE_18[0], upper: "20200101" }], inSet(["DE", "FR"]), null, "x"]) {
      await bad(
        changed((p) => (p.verifiableCredential[0].credentialSubject.statement = statement)),
        "statement",
      );
    }
    expect(asked).toEqual([]);
  });

  it("doesn't touch the node or verify an oversized presentation, even one with the right claims", async () => {
    const padded = changed((p) => (p.padding = "x".repeat(MAX_PRESENTATION_BYTES)));
    await bad(padded);
    const wide = changed((p) => (p.padding = "é".repeat(MAX_PRESENTATION_BYTES / 2)));
    expect(wide.length).toBeLessThan(MAX_PRESENTATION_BYTES); // under the limit in characters, over it in bytes
    await bad(wide);
    expect(asked).toEqual([]);
  });

  it("leaves room for the largest region", () => {
    const sizes = REGION_IDS.map((r) => REGIONS[r].countries.length);
    const countries = [...new Set([...REGIONS.africa.countries, "DE"])].sort(); // the made-up identity lives there
    expect(countries.length).toBeGreaterThan(Math.max(...sizes));
    expect(Buffer.byteLength(prove(inSet(countries)))).toBeLessThan(MAX_PRESENTATION_BYTES / 2);
  });

  it("doesn't touch the node for a Web3 ID credential, or for none or two", async () => {
    await bad(changed((p) => (p.verifiableCredential = [])));
    await bad(changed((p) => p.verifiableCredential.push(p.verifiableCredential[0])));
    await bad(changed((p) => (p.verifiableCredential[0].credentialSubject.id = `did:ccd:testnet:pkc:${"ab".repeat(32)}`)));
    await bad(changed((p) => (p.verifiableCredential[0].issuer = "did:ccd:testnet:sci:1:0/issuer")));
    await bad(changed((p) => (p.verifiableCredential[0].credentialSubject.proof.commitments = {})));
    expect(asked).toEqual([]);
  });

  it("doesn't touch the node for malformed input, and never calls it an outage", async () => {
    for (const json of ["nonsense", "", "null", "[]", "{}", "5"]) await bad(json);
    const subject = (edit: (s: any) => void) => changed((p) => edit(p.verifiableCredential[0].credentialSubject));
    await bad(subject((s) => delete s.proof));
    await bad(subject((s) => (s.proof = null)));
    await bad(subject((s) => (s.proof = "x")));
    await bad(subject((s) => (s.id = [s.id])));
    await bad(changed((p) => (p.verifiableCredential[0].issuer = [p.verifiableCredential[0].issuer])));
    await bad(changed((p) => (p.verifiableCredential[0].credentialSubject = null)));
    await bad(changed((p) => (p.verifiableCredential[0] = null)));
    await bad(changed((p) => (p.verifiableCredential = { length: 1 })));
    expect(asked).toEqual([]);
  });
});

describe("a check that couldn't be done", () => {
  it.each([
    ["the node is unavailable", Object.assign(new Error("down"), { code: "UNAVAILABLE" })],
    ["the node answers with another gRPC error", Object.assign(new Error("odd"), { code: "INTERNAL" })],
    ["the connection drops", new Error("read ECONNRESET")],
    ["something unexpected breaks", new TypeError("cannot read properties of undefined")],
  ])("isn't called a bad proof: %s", async (_name, error) => {
    node.getAccountInfo = async () => {
      throw error;
    };
    await expect(chain.check(age18, ASKED)).rejects.toBe(error);
    expect(error).not.toBeInstanceOf(InvalidPresentation);
  });
});
