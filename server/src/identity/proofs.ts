import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { AttributeKeyString, Web3StatementBuilder, parseYearMonth, type CredentialStatements } from "@concordium/web-sdk";
import { PRESET_IDS, REGIONS, type PresetId, type RegionId } from "@deplace/shared";
import { BoardError } from "../board/errors.js";
import type { BoardStore } from "../store/db.js";
import type { AccountInfoLookup } from "./account.js";

/** What a presentation proves, once its zero-knowledge proofs have been verified. */
export interface CheckedPresentation {
  challenge: string;
  credentials: {
    credId: string;
    issuer: number;
    network: string;
    kind: "account" | "web3";
    /** Within its validity period on chain. */
    active: boolean;
    statement: unknown;
  }[];
}

/** What the wallet was asked to prove, as plain JSON. */
export interface ExpectedClaims {
  challenge: string;
  statement: unknown;
}

/**
 * The proof itself is bad, or claims something else than was asked. Only the kind of problem is
 * kept, because SDK messages can hold parts of the presentation.
 */
export class InvalidPresentation extends Error {
  constructor(readonly reason: "proof" | "challenge" | "statement" = "proof") {
    super("the presentation did not verify");
    this.name = "InvalidPresentation";
  }
}

export interface PresentationChain {
  /** The identity providers that issue identities to people (not companies). */
  personalIssuers(): Promise<number[]>;
  /**
   * Throws InvalidPresentation if the proof is bad; any other error means the check couldn't be
   * done. Verifying takes longer the more a presentation claims, and its sender decides that, so
   * one that doesn't claim exactly `expected` is refused before any verifying. Those claims are
   * unverified at that point: they can only refuse, and the result must still be compared.
   */
  check(presentationJson: string, expected: ExpectedClaims): Promise<CheckedPresentation>;
}

interface Pending {
  account: string;
  preset: PresetId;
  issuers: number[];
  /** Exactly what the wallet was asked to prove, as plain JSON. */
  statement: unknown;
  expiresAt: number;
}

const CHALLENGE_TTL_MS = 5 * 60_000;
const MAX_OPEN_CHALLENGES = 10;
const HOUR_MS = 60 * 60_000;
/** Even one exact, size-limited check holds up the whole board for about half a second, so each account gets a limited number. */
const MAX_CHECKS_PER_HOUR = 20;

const REFUSALS: Record<InvalidPresentation["reason"], string> = {
  proof: "the proof did not verify; nothing was saved",
  challenge: "the proof was made for another challenge; nothing was saved",
  statement: "the proof is for another statement than the one asked for; nothing was saved",
};

/** Any value as plain JSON, bigints as strings, so values from the SDK and our own compare equal. */
export const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v ?? null, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
const isPreset = (v: unknown): v is PresetId => (PRESET_IDS as readonly unknown[]).includes(v);

/** The one statement a preset stands for. Regions are sets of countries of residence, sorted as proofs return them. */
function statementsFor(preset: PresetId, issuers: number[]): CredentialStatements {
  return new Web3StatementBuilder()
    .addForIdentityCredentials(issuers, (b) => {
      if (preset === "age-18") b.addMinimumAge(18);
      else if (preset === "age-21") b.addMinimumAge(21);
      else b.addMembership(AttributeKeyString.countryOfResidence, [...REGIONS[preset.slice("region:".length) as RegionId].countries]);
    })
    .getStatements();
}

/**
 * Lets a person prove an age or region preset once, with a Concordium identity proof. Only the
 * preset and its dates are kept: never the presentation, an attribute or a credential id.
 */
export class ProofDesk {
  /** By challenge. A Map keeps insertion order, so the oldest comes first. */
  private readonly pending = new Map<string, Pending>();
  private readonly checks = new Map<string, number[]>();

  constructor(
    private readonly d: {
      chain: PresentationChain;
      accounts: AccountInfoLookup;
      store: Pick<BoardStore, "putProof" | "proofs" | "deleteProofsExpiredBy">;
      now(): number;
    },
  ) {}

  /** A fresh challenge and statement for the wallet, tied to this account. */
  async challenge(account: string, preset: unknown): Promise<{ challenge: string; statements: CredentialStatements }> {
    if (!isPreset(preset)) throw new BoardError(400, `preset must be one of ${PRESET_IDS.join(", ")}`);
    const issuers = await this.reachingChain(() => this.d.chain.personalIssuers());
    const statements = statementsFor(preset, issuers);
    this.sweep();
    const open = [...this.pending].filter(([, p]) => p.account === account);
    for (const [old] of open.slice(0, Math.max(0, open.length - MAX_OPEN_CHALLENGES + 1))) this.pending.delete(old);
    const challenge = randomBytes(32).toString("hex");
    this.pending.set(challenge, { account, preset, issuers, statement: plain(statements[0]!.statement), expiresAt: this.d.now() + CHALLENGE_TTL_MS });
    return { challenge, statements };
  }

  /** Checks a presentation against the challenge it was made for, and saves the preset it proves. */
  async prove(account: string, challenge: unknown, presentation: unknown): Promise<{ preset: PresetId; expiresAt: number }> {
    if (typeof challenge !== "string") throw new BoardError(400, "challenge must be the one the board gave you");
    if (typeof presentation !== "string" || presentation.length === 0) throw new BoardError(400, "presentation must be the wallet's presentation as a JSON string");
    const asked = this.pending.get(challenge);
    if (!asked || asked.account !== account || asked.expiresAt < this.d.now()) {
      throw new BoardError(401, "unknown, used or expired proof challenge; start the proof again");
    }
    // Used up before anything is awaited, so a second request with it finds nothing.
    this.pending.delete(challenge);
    this.countCheck(account);

    let checked: CheckedPresentation;
    try {
      checked = await this.reachingChain(() => this.d.chain.check(presentation, { challenge, statement: asked.statement }));
    } catch (e) {
      if (e instanceof InvalidPresentation) throw new BoardError(400, REFUSALS[e.reason]);
      throw e;
    }
    if (checked.challenge !== challenge) throw new BoardError(400, REFUSALS.challenge);
    const c = checked.credentials[0];
    if (!c || checked.credentials.length !== 1 || c.kind !== "account") throw new BoardError(400, "the proof must come from exactly one account; nothing was saved");
    if (c.network !== "testnet") throw new BoardError(400, "the proof must come from testnet; nothing was saved");
    if (!c.active) throw new BoardError(400, "the account's identity has expired or isn't active yet; nothing was saved");
    if (!isDeepStrictEqual(plain(c.statement), asked.statement)) throw new BoardError(400, REFUSALS.statement);

    // The wallet lets its user pick any of their accounts, and a proof could have been borrowed
    // from someone else, so it counts only if the credential is this account's own on chain. An
    // account can hold other people's credentials too, and together they could meet a filter that
    // no one of them meets. So only the first counts, the one that can't be removed or replaced
    // and that also tells people from companies.
    const info = await this.reachingChain(() => this.d.accounts(account));
    const own = info?.accountCredentials[0];
    if (own?.value.type !== "normal" || own.value.contents.credId !== c.credId) {
      throw new BoardError(400, "the proof doesn't come from the first identity on the account you signed in with; choose that account in the wallet. Nothing was saved");
    }
    const { ipIdentity, policy } = own.value.contents;
    if (c.issuer !== ipIdentity || !asked.issuers.includes(ipIdentity)) {
      throw new BoardError(400, "the proof must come from an identity provider for people; nothing was saved");
    }
    const expiresAt = parseYearMonth(policy.validTo).getTime(); // the same cutoff the SDK uses
    const now = this.d.now();
    if (expiresAt <= now) throw new BoardError(400, "the account's identity has expired; nothing was saved");

    this.d.store.putProof(account, asked.preset, now, expiresAt);
    return { preset: asked.preset, expiresAt };
  }

  /** The presets this account has proved and that still count. */
  valid(account: string): ReadonlySet<PresetId> {
    return new Set(this.current(account).map((p) => p.preset));
  }

  /** The account's unexpired proofs, with their dates. */
  current(account: string): { preset: PresetId; provedAt: number; expiresAt: number }[] {
    const now = this.d.now();
    return this.d.store.proofs(account).filter((p) => p.expiresAt > now);
  }

  /** Deletes expired proofs, including those of people who never come back. */
  forgetExpired() {
    this.d.store.deleteProofsExpiredBy(this.d.now());
  }

  private countCheck(account: string) {
    const now = this.d.now();
    for (const [who, times] of this.checks) if (times.every((t) => t <= now - HOUR_MS)) this.checks.delete(who);
    const recent = (this.checks.get(account) ?? []).filter((t) => t > now - HOUR_MS);
    if (recent.length >= MAX_CHECKS_PER_HOUR) {
      throw new BoardError(429, "too many proofs tried this hour; try again later", { retryAfter: Math.ceil((recent[0]! + HOUR_MS - now) / 1000) });
    }
    this.checks.set(account, [...recent, now]);
  }

  /** Any failure other than a bad proof is a fixed 503: the original error can hold parts of a presentation. */
  private async reachingChain<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof InvalidPresentation) throw e;
      const code = (e as { code?: unknown } | null)?.code;
      console.warn(`[proofs] a check with the chain failed (${typeof code === "string" && /^[A-Z_]{1,32}$/.test(code) ? code : "no gRPC code"})`);
      throw new BoardError(503, "the board couldn't check this with the chain; nothing was saved, so try again", { retryable: true });
    }
  }

  private sweep() {
    const now = this.d.now();
    for (const [challenge, p] of this.pending) if (p.expiresAt < now) this.pending.delete(challenge);
  }
}
