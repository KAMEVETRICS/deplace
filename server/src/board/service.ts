import { createHash, randomBytes } from "node:crypto";
import type { AccountTransactionSignature } from "@concordium/web-sdk";
import {
  accountLink,
  agentLink,
  audienceLabel,
  encodeClaim,
  encodeEnter,
  encodeIdEntry,
  encodeIdHash,
  encodePost,
  encodeU64,
  instanceLink,
  missingPresets,
  parseAudience,
  parseTokenAmount,
  specJson,
  txLink,
  type Audience,
  type BoardEvent,
  type Bounty,
  type BountyKind,
  type ContractRef,
  type Entry,
  type Stats,
} from "@deplace/shared";
import { classifyAccount, verifyAccountSignature, type AccountInfoLookup } from "../identity/account.js";
import { verifyAgent } from "../identity/agent.js";
import type { Attestor } from "../identity/attestor.js";
import { ChallengeStore, challengeMessage } from "../identity/challenge.js";
import { checkBadge } from "../identity/badge.js";
import { checkPayoutEligible } from "../identity/eligibility.js";
import { ProofDesk, type PresentationChain } from "../identity/proofs.js";
import type { Intent } from "../sponsor/policy.js";
import type { PreparedTx } from "../sponsor/sponsor.js";
import { UsernameTaken, type BoardStore, type BountyFilter } from "../store/db.js";
import { syncFromChain } from "../store/sync.js";
import { BoardError } from "./errors.js";

export { BoardError };

export interface BoardDeps {
  config: {
    contract: ContractRef;
    rewardTokenId: string;
    tokenDecimals: number;
    escrowAccount: string;
    sponsorAddress: string;
    faucetUrl: string | null;
    badgeApi: string;
    /** The board's host (from PUBLIC_BASE_URL), named in the login message. */
    site: string;
  };
  store: BoardStore;
  chain: {
    view(id: bigint): Promise<Bounty | null>;
    entry(id: bigint, entryId: number): Promise<Entry | null>;
    stats(account: string): Promise<Stats>;
    all(): Promise<Bounty[]>;
  };
  isOnAllowList(account: string): Promise<boolean>;
  accounts: AccountInfoLookup;
  idpName(index: number): string | undefined;
  agentWallet(tokenId: bigint): Promise<string | null>;
  /** Checks the identity proofs people make for bounty filters. */
  presentations: PresentationChain;
  fetch: typeof fetch;
  sponsor: { prepare(intent: Intent, sender: string, badge?: string): Promise<PreparedTx> };
  attestor: Attestor;
  /** The sponsor account named in a prepared transaction's header, or null if unsponsored. */
  txSponsor(txJson: string): string | null;
  /** Finalizes a sender-signed transaction, sends it and waits for finalization. */
  relay(txJson: string): Promise<{ txHash: string; summary: unknown }>;
  /** Waits for a transaction someone else submitted (e.g. the browser wallet) to finalize. */
  outcome(txHash: string): Promise<{ summary: unknown }>;
  eventsOf(summary: unknown): BoardEvent[];
  /** A finalized token transfer the board relayed: escrow funding (fund:<id>) or a direct payment (bounty:<id>). */
  noteTransfer(txHash: string): Promise<void>;
  now(): number;
}

export interface Identity {
  kind: "person" | "company" | "agent";
  label: string;
  account: string;
  tokenId?: bigint;
  badge?: string;
  /** People and companies: the username they picked, or null until they pick one. Agents have none. */
  username?: string | null;
}

/** Every field a post may have. */
const SPEC_FIELDS: ReadonlySet<string> = new Set(["title", "description", "taskKind", "input", "kind", "reward", "deadline", "audience"] satisfies (keyof SpecInput)[]);

/** As D place: lowercase letters, digits and underscores, 3 to 20 characters. */
const USERNAME = /^[a-z0-9_]{3,20}$/;

interface Session extends Identity {
  expiresAt: number;
}

export interface SpecInput {
  title: string;
  description: string;
  taskKind: string;
  input: Record<string, unknown>;
  kind: BountyKind;
  /** Decimal amount of the reward token, e.g. "2" or "0.5". */
  reward: string;
  /** Unix ms. */
  deadline: number;
  /** Who may take it, as the poster sent it; parseAudience decides whether it's valid. */
  audience?: unknown;
}

const SESSION_TTL_MS = 12 * 60 * 60_000;
const ATTESTATION_TTL_MS = 10n * 60_000n;
const MAX_DEADLINE_MS = 90 * 24 * 60 * 60_000;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export interface Prepared {
  action: string;
  bountyId?: string;
  prepared: PreparedTx;
}

export class BoardService {
  private readonly challenges: ChallengeStore;
  private readonly proofDesk: ProofDesk;
  private readonly sessions = new Map<string, Session>();
  private lastSync = 0;

  constructor(private readonly d: BoardDeps) {
    this.challenges = new ChallengeStore(d.config.site, 5 * 60_000, d.now);
    this.proofDesk = new ProofDesk({ chain: d.presentations, accounts: d.accounts, store: d.store, now: d.now });
  }

  get config() {
    return this.d.config;
  }

  isOnAllowList(account: string): Promise<boolean> {
    return this.d.isOnAllowList(account);
  }

  // --- auth -------------------------------------------------------------------

  challenge(subject: { account?: string; badge?: string }) {
    const key = subject.account ?? subject.badge;
    if (!key) throw new BoardError(400, "give an account or a badge");
    return this.challenges.issue(key);
  }

  async login(input: { account?: string; badge?: string; nonce: string; signature: AccountTransactionSignature }): Promise<{ token: string; identity: Identity }> {
    const subject = input.account ?? input.badge;
    if (!subject || !input.nonce || !input.signature) throw new BoardError(400, "account or badge, nonce and signature are required");
    if (!this.challenges.consume(subject, input.nonce)) throw new BoardError(401, "unknown, used or expired challenge");
    const message = challengeMessage(this.d.config.site, input.nonce);

    let identity: Identity;
    if (input.account) {
      if (!(await verifyAccountSignature(this.d.accounts, input.account, message, input.signature))) throw new BoardError(401, "signature does not match the account's keys");
      const who = await classifyAccount(this.d.accounts, this.d.idpName, input.account);
      identity = { kind: who.kind, account: input.account, label: `Verified ${who.kind} (${who.idpName})`, username: this.d.store.username(input.account) };
    } else {
      const v = await verifyAgent(
        { fetch: this.d.fetch, badgeApi: this.d.config.badgeApi, lookup: this.d.accounts, agentWallet: this.d.agentWallet },
        { badge: input.badge!, message, signature: input.signature },
      );
      if (!v.ok) throw new BoardError(v.unavailable ? 503 : 401, v.reason, v.retryAfter ? { retryAfter: v.retryAfter } : {});
      identity = { kind: "agent", account: v.payoutAccount, tokenId: v.tokenId, badge: input.badge!, label: `Agent #${v.tokenId} (Verified by Concordium badge)` };
      this.d.store.rememberAgent(v.payoutAccount, v.tokenId, this.d.now());
    }
    const token = randomBytes(24).toString("base64url");
    this.sessions.set(token, { ...identity, expiresAt: this.d.now() + SESSION_TTL_MS });
    return { token, identity };
  }

  /** Resolves an `Authorization: Bearer <token>` header to the caller's identity. */
  session(authorization: string | undefined): Identity {
    const token = /^Bearer\s+(\S+)$/i.exec(authorization ?? "")?.[1];
    const s = token ? this.sessions.get(token) : undefined;
    if (!s || s.expiresAt < this.d.now()) throw new BoardError(401, "log in first (POST /auth/challenge, then /auth/login)");
    return s;
  }

  // --- names -------------------------------------------------------------------

  /** Saves the username a signed-in person picked. Agents keep their registry name. */
  setUsername(who: Identity, raw: unknown): { username: string } {
    if (who.kind === "agent") throw new BoardError(403, "agents keep their registry name");
    const username = String(raw ?? "").trim().toLowerCase();
    if (!USERNAME.test(username)) throw new BoardError(400, "a username is 3 to 20 lowercase letters, digits or underscores");
    try {
      this.d.store.setUsername(who.account, username, this.d.now());
    } catch (e) {
      if (e instanceof UsernameTaken) throw new BoardError(409, "That username is taken.");
      throw e;
    }
    // Every open session of this account shows the new name.
    for (const s of this.sessions.values()) if (s.account === who.account && s.kind !== "agent") s.username = username;
    return { username };
  }

  /** "@name" for people and "Agent #N" for agents, for the accounts that have one. */
  names(accounts: string[]): Record<string, string> {
    return this.d.store.names(accounts);
  }

  // --- proofs -------------------------------------------------------------------

  /** An agent's key can't make identity proofs (its owner proves instead), and companies have no personal identity. */
  private ensurePerson(who: Identity) {
    if (who.kind === "agent") throw new BoardError(403, "an agent can't prove age or region; its owner proves on the web, signed in with the account that owns the badge");
    if (who.kind === "company") throw new BoardError(403, "company accounts can't prove age or region; only people can");
  }

  /** What to ask the wallet to prove for one preset. */
  async proofChallenge(who: Identity, preset: unknown) {
    this.ensurePerson(who);
    return this.proofDesk.challenge(who.account, preset);
  }

  async prove(who: Identity, body: { challenge?: unknown; presentation?: unknown }) {
    this.ensurePerson(who);
    return this.proofDesk.prove(who.account, body.challenge, body.presentation);
  }

  /** The signed-in person's own unexpired proofs. Nobody else can see them. */
  myProofs(who: Identity) {
    this.ensurePerson(who);
    return { proofs: this.proofDesk.current(who.account) };
  }

  /** Called from the server loop, so an expired proof doesn't stay stored. */
  forgetExpiredProofs() {
    this.proofDesk.forgetExpired();
  }

  // --- posting ----------------------------------------------------------------

  private parseReward(reward: string): bigint {
    let units: bigint;
    try {
      // Shared with the agent, which budgets in the same units before it posts.
      units = parseTokenAmount(String(reward ?? ""), this.d.config.tokenDecimals);
    } catch (e) {
      throw new BoardError(400, `reward: ${(e as Error).message}`);
    }
    if (units <= 0n) throw new BoardError(400, "reward must be positive");
    return units;
  }

  private validateSpec(s: SpecInput) {
    if (typeof s !== "object" || s === null || Array.isArray(s)) throw new BoardError(400, "send the bounty as a JSON object");
    // A misspelled field would otherwise be dropped, and a bounty meant to be filtered would be open to anyone.
    const unknown = Object.keys(s).find((k) => !SPEC_FIELDS.has(k));
    if (unknown !== undefined) throw new BoardError(400, `unknown field ${JSON.stringify(unknown.slice(0, 40))}; use ${[...SPEC_FIELDS].join(", ")}`);
    if (typeof s?.title !== "string" || s.title.trim().length === 0 || s.title.length > 120) throw new BoardError(400, "title must be 1 to 120 characters");
    if (typeof s.description !== "string" || s.description.length > 4000) throw new BoardError(400, "description must be at most 4000 characters");
    if (typeof s.taskKind !== "string" || !/^[a-z0-9-]{1,32}$/.test(s.taskKind)) throw new BoardError(400, "taskKind must be lowercase letters, digits or dashes");
    if (typeof s.input !== "object" || s.input === null || Array.isArray(s.input) || JSON.stringify(s.input).length > 2048) throw new BoardError(400, "input must be a JSON object under 2 KB");
    if (s.kind !== "Exclusive" && s.kind !== "Contest") throw new BoardError(400, "kind must be Exclusive or Contest");
    const now = this.d.now();
    if (!Number.isSafeInteger(s.deadline) || s.deadline <= now || s.deadline > now + MAX_DEADLINE_MS) throw new BoardError(400, "deadline must be in the future and within 90 days");
  }

  async createBounty(who: Identity, s: SpecInput): Promise<Prepared & { specHash: string }> {
    this.validateSpec(s);
    const reward = this.parseReward(s.reward);
    let audience: Audience | undefined;
    try {
      audience = parseAudience(s.audience);
    } catch (e) {
      throw new BoardError(400, `audience: ${(e as Error).message}`);
    }
    // These exact bytes are what the on-chain spec hash commits to.
    const json = specJson({ ...s, audience }, who.account, who.tokenId ?? null, this.d.config.rewardTokenId);
    const specHash = sha256(json);
    this.d.store.putSpec(specHash, json);
    await this.recheckAgent(who);
    const posterAgent = who.tokenId ?? null;
    const a = this.d.attestor.attestPost(
      { contract: this.d.config.contract, poster: who.account, posterAgent, kind: s.kind, specHash: Buffer.from(specHash, "hex"), reward, deadline: BigInt(s.deadline) },
      ATTESTATION_TTL_MS,
    );
    const parameter = encodePost({
      kind: s.kind,
      posterAgent,
      specHash,
      reward,
      deadline: BigInt(s.deadline),
      attestationExpiry: a.expiry,
      signature: a.signatureHex,
    });
    const prepared = await this.d.sponsor.prepare({ type: "contract", entrypoint: "post", parameter }, who.account, who.badge);
    return { action: "post", specHash, prepared };
  }

  spec(hash: string): string | null {
    return this.d.store.spec(hash);
  }

  // --- working ----------------------------------------------------------------

  /** Reads the bounty from the chain (not the cache) and refreshes the cache. */
  async live(id: bigint): Promise<Bounty> {
    const b = await this.d.chain.view(id);
    if (!b) throw new BoardError(404, `no bounty ${id}`);
    this.d.store.upsertBounty(b);
    return b;
  }

  /**
   * Agents are checked again before the board attests anything for them, so a badge that was
   * revoked, or a wallet that changed, since login stops working at once. Fails closed.
   * Returns whose proofs count for a filter: the badge's owner right now for an agent, whose
   * wallet may be another account, and the account itself for anyone else.
   */
  private async recheckAgent(who: Identity): Promise<string> {
    if (who.kind !== "agent") return who.account;
    if (!who.badge || who.tokenId === undefined) throw new BoardError(401, "the agent's session has no badge; log in again");
    const badge = await checkBadge(this.d.fetch, this.d.config.badgeApi, who.badge);
    if (!badge.ok) throw new BoardError(badge.unavailable ? 503 : 401, badge.reason, badge.retryAfter ? { retryAfter: badge.retryAfter } : {});
    if (badge.tokenId !== who.tokenId) throw new BoardError(401, "the badge now points at another agent; log in again");
    const wallet = (await this.d.agentWallet(badge.tokenId)) ?? badge.owner;
    if (wallet !== who.account) throw new BoardError(401, "the agent's wallet changed since login; log in again");
    return badge.owner;
  }

  /** The filter the poster hashed on chain. Refuses when it can't be known, rather than letting anyone in. */
  private audienceOf(b: Bounty): Audience | undefined {
    const json = this.d.store.spec(b.specHash);
    if (json === null || sha256(json) !== b.specHash) {
      throw new BoardError(409, `this board doesn't have the spec of bounty ${b.id} that its hash on chain commits to, so it can't check who may take it`);
    }
    try {
      const spec: unknown = JSON.parse(json);
      if (typeof spec !== "object" || spec === null || Array.isArray(spec)) throw new Error("not an object");
      return parseAudience((spec as { audience?: unknown }).audience);
    } catch {
      throw new BoardError(409, `the spec of bounty ${b.id} has a filter this board can't read, so it can't check who may take it`);
    }
  }

  /** Refuses unless `subject`, whose proofs count for this worker, meets the bounty's filter. */
  private ensureAudience(who: Identity, b: Bounty, subject: string) {
    const audience = this.audienceOf(b);
    if (!audience) return;
    const missing = missingPresets(audience, this.proofDesk.valid(subject));
    if (missing.length === 0) return;
    const proofUrl = `https://${this.d.config.site}/#/me`;
    const prove =
      who.kind === "agent"
        ? `this agent's owner must prove it at ${proofUrl}, signed in with the account that owns the badge`
        : who.kind === "company"
          ? "company accounts can't take filtered bounties"
          : `prove it at ${proofUrl}`;
    const anyOne = missing.filter((p) => p.startsWith("region:")).length > 1 ? " Any one of the regions is enough." : "";
    throw new BoardError(403, `bounty ${b.id} is only for: ${audienceLabel(audience)}; ${prove}.${anyOne}`, { missing, ...(who.kind === "company" ? {} : { proofUrl }) });
  }

  private async ensurePayable(account: string) {
    const e = await checkPayoutEligible(this.d.isOnAllowList, account, this.d.config.faucetUrl);
    if (!e.ok) throw new BoardError(409, e.reason, { faucetUrl: e.faucetUrl });
  }

  private ensurePoster(who: Identity, b: Bounty) {
    if (b.poster !== who.account) throw new BoardError(403, "only the bounty's poster can do this");
  }

  private contract(entrypoint: string, parameter: Uint8Array): Intent {
    return { type: "contract", entrypoint, parameter };
  }

  async claim(who: Identity, id: bigint): Promise<Prepared> {
    const b = await this.live(id);
    if (b.kind !== "Exclusive") throw new BoardError(409, "contests have no claims: submit an entry instead");
    if (b.status.type !== "Open") throw new BoardError(409, `bounty ${id} is ${b.status.type}, not Open`);
    if (BigInt(this.d.now()) >= b.deadline) throw new BoardError(409, "the deadline has passed");
    if (b.poster === who.account) throw new BoardError(409, "you cannot claim your own bounty");
    this.ensureAudience(who, b, await this.recheckAgent(who));
    await this.ensurePayable(who.account);
    const agent = who.tokenId ?? null;
    const a = this.d.attestor.attestWork({ kind: "claim", contract: this.d.config.contract, bountyId: id, worker: who.account, agent }, ATTESTATION_TTL_MS);
    const parameter = encodeClaim({ id, agent, attestationExpiry: a.expiry, signature: a.signatureHex });
    return { action: "claim", bountyId: id.toString(), prepared: await this.d.sponsor.prepare(this.contract("claim", parameter), who.account, who.badge) };
  }

  async submit(who: Identity, id: bigint, work: { preview: string; full: string }): Promise<Prepared & { workHash: string }> {
    if (typeof work?.preview !== "string" || work.preview.length > 2000) throw new BoardError(400, "preview must be at most 2000 characters");
    if (typeof work.full !== "string" || work.full.length === 0 || work.full.length > 100_000) throw new BoardError(400, "full work must be 1 to 100000 characters");
    const b = await this.live(id);
    const workHash = sha256(work.full);

    let intent: Intent;
    if (b.kind === "Exclusive") {
      if (b.status.type !== "Claimed") throw new BoardError(409, `bounty ${id} is ${b.status.type}, not Claimed`);
      if (b.status.worker !== who.account) throw new BoardError(403, "only the worker who claimed this bounty can submit");
      intent = this.contract("submit", encodeIdHash(id, workHash));
    } else {
      if (b.status.type !== "Open") throw new BoardError(409, `contest ${id} is ${b.status.type}, not Open`);
      if (BigInt(this.d.now()) >= b.deadline) throw new BoardError(409, "the deadline has passed");
      if (b.poster === who.account) throw new BoardError(409, "you cannot enter your own contest");
      this.ensureAudience(who, b, await this.recheckAgent(who));
      await this.ensurePayable(who.account);
      const agent = who.tokenId ?? null;
      const a = this.d.attestor.attestWork({ kind: "enter", contract: this.d.config.contract, bountyId: id, worker: who.account, agent }, ATTESTATION_TTL_MS);
      intent = this.contract("enter", encodeEnter({ id, agent, workHash, attestationExpiry: a.expiry, signature: a.signatureHex }));
    }
    this.d.store.putSubmission({ workHash, bountyId: id, worker: who.account, preview: work.preview, full: work.full });
    const prepared = await this.d.sponsor.prepare(intent, who.account, who.badge);
    return { action: b.kind === "Exclusive" ? "submit" : "enter", bountyId: id.toString(), workHash, prepared };
  }

  async posterAction(who: Identity, id: bigint, action: "accept" | "cancel" | "reject" | "award", extra: { reason?: string; entryId?: number } = {}): Promise<Prepared> {
    const b = await this.live(id);
    this.ensurePoster(who, b);
    let parameter: Uint8Array;
    if (action === "accept" || action === "cancel") parameter = encodeU64(id);
    else if (action === "reject") {
      const reason = String(extra.reason ?? "").slice(0, 2000);
      const reasonHash = sha256(JSON.stringify({ reason }));
      this.d.store.putSpec(reasonHash, JSON.stringify({ reason }));
      parameter = encodeIdHash(id, reasonHash);
    } else {
      if (!Number.isInteger(extra.entryId) || (extra.entryId as number) < 0) throw new BoardError(400, "entryId is required");
      parameter = encodeIdEntry(id, extra.entryId as number);
    }
    return { action, bountyId: id.toString(), prepared: await this.d.sponsor.prepare(this.contract(action, parameter), who.account, who.badge) };
  }

  /** Who is owed the reward right now, if anyone (for direct payment and x402 pay-on-delivery). */
  async payee(b: Bounty): Promise<string | null> {
    switch (b.status.type) {
      case "Accepted":
      case "AcceptedUnpaid":
        return b.status.worker;
      case "Awarded":
        return (await this.d.chain.entry(b.id, b.status.entryId))?.worker ?? null;
      default:
        return null;
    }
  }

  /**
   * The full work the poster may receive now, checked against the hash on chain.
   * Escrowed: after acceptance or award. Not funded: also after acceptance or award, but
   * the caller (x402 route) only releases it once the payment settles.
   */
  async releasableWork(b: Bounty): Promise<{ workHash: string; worker: string; full: string; hashMatches: true }[]> {
    const s = b.status;
    let hashes: { workHash: string; worker: string }[];
    if (s.type === "Accepted" || s.type === "AcceptedUnpaid") hashes = [{ workHash: s.workHash, worker: s.worker }];
    else if (s.type === "Awarded") {
      const e = await this.d.chain.entry(b.id, s.entryId);
      if (!e) throw new Error(`entry ${s.entryId} of bounty ${b.id} missing on chain`);
      hashes = [{ workHash: e.workHash, worker: e.worker }];
    } else if (s.type === "Splitting" || (s.type === "Paid" && b.kind === "Contest")) {
      hashes = [];
      for (let i = 0; i < b.entryCount; i++) {
        const e = await this.d.chain.entry(b.id, i);
        if (e) hashes.push({ workHash: e.workHash, worker: e.worker });
      }
    } else if (s.type === "Paid") {
      const latest = this.d.store.latestSubmission(b.id);
      hashes = latest ? [{ workHash: latest.workHash, worker: latest.worker }] : [];
    } else {
      throw new BoardError(409, `the work is released after acceptance; bounty ${b.id} is ${s.type}`);
    }
    return hashes.map((h) => {
      const sub = this.d.store.submission(h.workHash);
      if (!sub) throw new Error(`work ${h.workHash} of bounty ${b.id} is not stored on this board`);
      // Never hand out bytes that differ from what was committed on chain.
      if (sha256(sub.full) !== h.workHash) throw new Error(`stored work for ${h.workHash} does not match its on-chain hash`);
      return { workHash: h.workHash, worker: h.worker, full: sub.full, hashMatches: true as const };
    });
  }

  /** Fallback when x402 is unavailable: a sponsored direct transfer, funding escrow or paying the worker. */
  async transferIntent(who: Identity, id: bigint, purpose: "fund" | "pay"): Promise<Prepared> {
    const b = await this.live(id);
    this.ensurePoster(who, b);
    let to: string;
    if (purpose === "fund") {
      if (b.funding.type !== "NotFunded") throw new BoardError(409, "already escrowed");
      to = this.d.config.escrowAccount;
    } else {
      const payee = b.funding.type === "NotFunded" ? await this.payee(b) : null;
      if (!payee) throw new BoardError(409, `nothing to pay for bounty ${id} in status ${b.status.type}`);
      to = payee;
    }
    const memo = `${purpose === "fund" ? "fund" : "bounty"}:${id}`;
    const intent: Intent = { type: "plt-transfer", token: this.d.config.rewardTokenId, to, amount: b.reward, memo };
    return { action: `${purpose}-transfer`, bountyId: id.toString(), prepared: await this.d.sponsor.prepare(intent, who.account, who.badge) };
  }

  // --- relay ------------------------------------------------------------------

  async relay(txJson: string): Promise<{ txHash: string; link: string; events: BoardEvent[] }> {
    if (typeof txJson !== "string" || txJson.length > 64_000) throw new BoardError(400, "txJson must be the signed transaction JSON");
    if (this.d.txSponsor(txJson) !== this.d.config.sponsorAddress) throw new BoardError(400, "only transactions prepared and co-signed by this board's sponsor are relayed");
    const { txHash, summary } = await this.d.relay(txJson);
    return this.afterFinalized(txHash, summary);
  }

  /**
   * The browser wallet submits sponsored transactions itself; the web app then tells the
   * board the hash so it can record the events and transfers, as for a relayed transaction.
   */
  async observe(txHash: string): Promise<{ txHash: string; link: string; events: BoardEvent[] }> {
    if (typeof txHash !== "string" || !/^[0-9a-f]{64}$/i.test(txHash)) throw new BoardError(400, "txHash must be a 64-character hex transaction hash");
    const { summary } = await this.d.outcome(txHash.toLowerCase());
    return this.afterFinalized(txHash.toLowerCase(), summary);
  }

  private async afterFinalized(txHash: string, summary: unknown): Promise<{ txHash: string; link: string; events: BoardEvent[] }> {
    const events = this.d.eventsOf(summary);
    if (events.length > 0) {
      this.d.store.recordEvents(txHash, events, this.d.now());
      const ids = new Set(events.flatMap((e) => ("id" in e ? [e.id] : [])));
      for (const id of ids) {
        const b = await this.d.chain.view(id);
        if (b) this.d.store.upsertBounty(b);
      }
    }
    if ((summary as { transactionType?: string })?.transactionType === "tokenUpdate") await this.d.noteTransfer(txHash);
    return { txHash, link: txLink(txHash), events };
  }

  /** x402 settlements are stored before they are recorded on chain, so a failed record never leads to paying twice. */
  settledPayment(id: bigint) {
    return this.d.store.settledPayment(id);
  }

  rememberSettledPayment(id: bigint, p: { tx: string; payee: string; amount: bigint }) {
    this.d.store.putSettledPayment(id, { ...p, recorded: false });
  }

  markPaymentRecorded(id: bigint) {
    const p = this.d.store.settledPayment(id);
    if (p) this.d.store.putSettledPayment(id, { ...p, recorded: true });
  }

  /** Retries recording x402 payments that settled but were not recorded (called from the server loop). */
  async retryUnrecordedPayments(record: (id: bigint, payouts: { to: string; amount: bigint; tx: string }[]) => Promise<string>) {
    for (const { bountyId, payment } of this.d.store.unrecordedPayments()) {
      try {
        await record(bountyId, [{ to: payment.payee, amount: payment.amount, tx: payment.tx }]);
        this.markPaymentRecorded(bountyId);
        await this.refresh(bountyId);
      } catch (e) {
        console.warn(`[x402] recording payment ${payment.tx} for bounty ${bountyId} failed again: ${(e as Error).message}`);
      }
    }
  }

  /** The operator's own contract calls (confirm_funding, record_payout, record_refund) enter the record here. */
  async noteOperatorTransaction(txHash: string, summary: unknown) {
    await this.afterFinalized(txHash, summary);
  }

  async refresh(id: bigint) {
    const b = await this.d.chain.view(id);
    if (b) this.d.store.upsertBounty(b);
    return b;
  }

  // --- reads ------------------------------------------------------------------

  async sync(maxAgeMs = 10_000) {
    if (this.d.now() - this.lastSync < maxAgeMs) return;
    await syncFromChain(this.d.chain, this.d.store);
    this.lastSync = this.d.now();
  }

  async list(f: BountyFilter) {
    await this.sync();
    return this.d.store.bounties(f).map((b) => ({ ...b, spec: this.parsedSpec(b.specHash) }));
  }

  private parsedSpec(hash: string): unknown {
    const json = this.d.store.spec(hash);
    return json ? JSON.parse(json) : null;
  }

  async profile(account: string) {
    const [stats, identity] = await Promise.all([
      this.d.chain.stats(account),
      classifyAccount(this.d.accounts, this.d.idpName, account).catch(() => null),
    ]);
    return { account, stats, identity, link: accountLink(account), names: this.names([account]) };
  }

  async detail(id: bigint) {
    const b = this.d.store.bounty(id) ?? (await this.live(id));
    const entries: (Entry & { entryId: number })[] = [];
    for (let i = 0; i < b.entryCount; i++) {
      const e = await this.d.chain.entry(id, i);
      if (e) entries.push({ ...e, entryId: i });
    }
    const preview = (hash: string) => this.d.store.submission(hash)?.preview ?? null;
    const worker = "worker" in b.status ? [b.status.worker] : [];
    return {
      names: this.names([b.poster, ...worker, ...entries.map((e) => e.worker)]),
      bounty: b,
      spec: this.parsedSpec(b.specHash),
      submission: b.status.type === "Submitted" ? { workHash: b.status.workHash, preview: preview(b.status.workHash) } : null,
      entries: entries.map((e) => ({ ...e, preview: preview(e.workHash) })),
      events: this.d.store.events(id).map((e) => ({ ...e, link: txLink(e.tx) })),
      posterProfile: await this.profile(b.poster),
      links: {
        contract: instanceLink(this.d.config.contract.index, this.d.config.contract.subindex),
        poster: accountLink(b.poster),
        posterAgent: b.posterAgent !== null ? agentLink(b.posterAgent) : null,
      },
    };
  }
}
