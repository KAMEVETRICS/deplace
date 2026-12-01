// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const ME = "4jKZns1aveRVjBmGrvTp9ovsptBMktCJgoZ3zC5XTRsVrqjyuF";
const OTHER = "3qedXEmjY43FLLSpB8tsFAc2gZsmydxd7V6vYh1QJhDbukYVoQ";
const { api, provider, ApiError, listeners, wallet } = vi.hoisted(() => {
  class ApiError extends Error {
    constructor(
      readonly status: number,
      message: string,
      readonly data: Record<string, unknown>,
    ) {
      super(message);
    }
  }
  // Keeps the app's listeners, so a test can switch accounts as the wallet does.
  const listeners: Record<string, ((...args: unknown[]) => void)[]> = {};
  const wallet = { account: "" };
  const provider = {
    on(event: string, fn: (...args: unknown[]) => void) {
      (listeners[event] ??= []).push(fn);
      return provider;
    },
    removeListener(event: string, fn: (...args: unknown[]) => void) {
      listeners[event] = (listeners[event] ?? []).filter((f) => f !== fn);
      return provider;
    },
    requestVerifiablePresentation: vi.fn(),
  };
  const api = {
    config: vi.fn(async () => ({ decimals: 6, rewardToken: "EUDemo" })),
    schema: vi.fn(async () => ({ type: "ModuleSchema", value: "" })),
    challenge: vi.fn(async () => ({ nonce: "n", message: "m" })),
    login: vi.fn(),
    proofChallenge: vi.fn(),
    prove: vi.fn(),
    act: vi.fn(),
    bounties: vi.fn(async () => ({ bounties: [], names: {} })),
  };
  return { api, provider, ApiError, listeners, wallet };
});
vi.mock("../src/api.js", () => ({ api, ApiError, setToken: vi.fn() }));
vi.mock("../src/wallet.js", async (original) => ({
  ...(await original<typeof import("../src/wallet.js")>()), // the real requestProof
  connectWallet: vi.fn(async () => ({ provider, account: wallet.account })),
  signChallenge: vi.fn(async () => ({})),
}));
const { App } = await import("../src/App.js");
const { SessionProvider, useSession } = await import("../src/session.js");

const CHALLENGE = { challenge: "ab".repeat(32), statements: [{ idQualifier: { type: "cred", issuers: [0] }, statement: [] }] };
const results: boolean[] = [];

function Probe() {
  const s = useSession();
  return (
    <div>
      <p>account: {s.account ?? "none"}</p>
      <p>busy: {String(s.busy)}</p>
      <i data-testid="toast" data-text={s.toast?.text ?? ""} />
      <button onClick={s.signOut}>leave</button>
      <button onClick={() => void s.connect()}>connect</button>
      <button onClick={() => void s.prove("age-18").then((ok) => results.push(ok))}>prove</button>
      <button onClick={() => void s.run("Claim", () => api.act())}>claim</button>
      <App />
    </div>
  );
}

beforeEach(async () => {
  results.length = 0;
  wallet.account = ME;
  for (const k of Object.keys(listeners)) delete listeners[k];
  location.hash = "#/board";
  api.login.mockResolvedValue({ token: "t", identity: { kind: "person", label: "Verified person", account: ME, username: "alice" } });
  api.proofChallenge.mockResolvedValue(CHALLENGE);
  api.prove.mockResolvedValue({ preset: "age-18", expiresAt: 1 });
  provider.requestVerifiablePresentation.mockResolvedValue({ made: "up" });
  render(
    <SessionProvider>
      <Probe />
    </SessionProvider>,
  );
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

async function connect() {
  fireEvent.click(screen.getByRole("button", { name: "connect" }));
  await screen.findByText(`account: ${ME}`);
  await screen.findByText("busy: false");
}
async function prove(expected: boolean) {
  const before = results.length;
  fireEvent.click(screen.getByRole("button", { name: "prove" }));
  await waitFor(() => expect(results).toHaveLength(before + 1));
  expect(results.at(-1)).toBe(expected);
  await screen.findByText("busy: false");
}

const NOT_PROVED = "Nothing was saved. The wallet can only prove a statement that is true for the account you signed in with. Check that this account is selected in the wallet, then try again.";

describe("the footer", () => {
  it("says who controls the escrow, and doesn't claim the contract does", () => {
    const text = document.querySelector(".foot-note")!.textContent!;
    expect(text).toMatch(/The board controls the escrow account/);
    expect(text).toMatch(/contract can't stop someone with the escrow key from moving the money/);
    expect(text).toMatch(/before mainnet/);
    expect(text).not.toMatch(/only as|reach testnet/);
  });
});

describe("proving a preset", () => {
  it("asks the board, then the wallet, then has the board check the answer", async () => {
    await connect();
    await prove(true);
    expect(api.proofChallenge.mock.calls).toEqual([["age-18"]]);
    expect(provider.requestVerifiablePresentation.mock.calls).toEqual([[CHALLENGE.challenge, CHALLENGE.statements]]);
    expect(api.prove.mock.calls).toEqual([[CHALLENGE.challenge, '{"made":"up"}']]);
    expect(screen.getByText(/18\+ is saved/)).toBeTruthy();
  });

  it("explains a request the wallet refused or the person closed, saves nothing, and can be tried again", async () => {
    await connect();
    provider.requestVerifiablePresentation.mockRejectedValueOnce(new Error("The request was rejected"));
    await prove(false);
    expect(screen.getByText(NOT_PROVED)).toBeTruthy();
    expect(api.prove).not.toHaveBeenCalled();

    await prove(true);
    expect(api.proofChallenge).toHaveBeenCalledTimes(2); // a new challenge
  });

  it("keeps the advice for a locked wallet", async () => {
    await connect();
    provider.requestVerifiablePresentation.mockRejectedValueOnce(new Error("Site is not whitelisted"));
    await prove(false);
    expect(screen.getByText(/Unlock the wallet/)).toBeTruthy();
  });

  it("shows the board's own message when the board refuses the proof", async () => {
    await connect();
    api.prove.mockRejectedValueOnce(new ApiError(400, "the proof comes from another account; choose the account you signed in with", {}));
    await prove(false);
    expect(screen.getByText(/comes from another account/)).toBeTruthy();
  });

  it("asks nobody when signed out", async () => {
    await prove(false);
    expect(screen.getByText("Connect your wallet first.")).toBeTruthy();
    expect(api.proofChallenge).not.toHaveBeenCalled();
  });
});

describe("signing out or switching accounts during a proof", () => {
  /** A promise the test settles when it wants to. */
  function later<T>() {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((a, b) => ((resolve = a), (reject = b)));
    return { promise, resolve, reject };
  }
  const fire = (event: string, ...args: unknown[]) => act(() => (listeners[event] ?? []).forEach((f) => f(...args)));
  const toast = () => screen.getByTestId("toast").dataset.text!;
  const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
  const start = () => fireEvent.click(screen.getByRole("button", { name: "prove" }));
  const SWITCHED = /switched accounts.*proving 18\+ for 4jKZns…rqjyuF.*switch the wallet back to that account.*connect again/i;

  it("never sends a proof the wallet makes after the switch, and says which account to use", async () => {
    await connect();
    const wait = later<object>();
    provider.requestVerifiablePresentation.mockReturnValueOnce(wait.promise);
    start();
    await waitFor(() => expect(provider.requestVerifiablePresentation).toHaveBeenCalledOnce());
    fire("accountChanged", OTHER);
    expect(toast()).toMatch(SWITCHED);
    expect(screen.getByText("busy: false")).toBeTruthy(); // ready to connect again at once

    wait.resolve({ made: "up" });
    await settle();
    expect(results).toEqual([false]);
    expect(api.prove).not.toHaveBeenCalled();
    expect(toast()).toMatch(SWITCHED);
  });

  it("doesn't ask the wallet once the account has switched", async () => {
    await connect();
    const wait = later<typeof CHALLENGE>();
    api.proofChallenge.mockReturnValueOnce(wait.promise);
    start();
    await waitFor(() => expect(api.proofChallenge).toHaveBeenCalledOnce());
    fire("accountChanged", OTHER);
    wait.resolve(CHALLENGE);
    await settle();
    expect(provider.requestVerifiablePresentation).not.toHaveBeenCalled();
    expect(results).toEqual([false]);
    expect(toast()).toMatch(SWITCHED);
  });

  it.each(["saves", "refuses"])("doesn't show the result to a signed-out page when the board %s a proof it was already checking", async (way) => {
    await connect();
    const wait = later<object>();
    api.prove.mockReturnValueOnce(wait.promise);
    start();
    await waitFor(() => expect(api.prove).toHaveBeenCalledOnce());
    fire("accountChanged", OTHER);
    if (way === "saves") wait.resolve({ preset: "age-18", expiresAt: 1 });
    else wait.reject(new ApiError(400, "the proof did not verify", {}));
    await settle();
    expect(results).toEqual([false]);
    expect(toast()).toMatch(SWITCHED);
    expect(toast()).toMatch(/may already be saved/);
  });

  it("keeps one account's old proof away from the next account's session, message and buttons", async () => {
    await connect();
    const old = later<object>();
    provider.requestVerifiablePresentation.mockReturnValueOnce(old.promise);
    start();
    await waitFor(() => expect(provider.requestVerifiablePresentation).toHaveBeenCalledOnce());
    fire("accountChanged", OTHER);

    wallet.account = OTHER;
    fireEvent.click(screen.getByRole("button", { name: "connect" }));
    await screen.findByText(`account: ${OTHER}`);
    await screen.findByText("busy: false");
    const next = later<object>();
    provider.requestVerifiablePresentation.mockReturnValueOnce(next.promise);
    start();
    await waitFor(() => expect(provider.requestVerifiablePresentation).toHaveBeenCalledTimes(2));
    const message = toast();

    old.resolve({ made: "by the first account" });
    await settle();
    expect(api.prove).not.toHaveBeenCalled();
    expect(toast()).toBe(message);
    expect(screen.getByText("busy: true")).toBeTruthy(); // the second account's proof is still waiting

    next.resolve({ made: "by the second account" });
    await waitFor(() => expect(results).toEqual([false, true]));
    expect(api.prove.mock.calls).toEqual([[CHALLENGE.challenge, '{"made":"by the second account"}']]);
  });

  it("ignores a proof that finishes after signing out, or after the wallet disconnects", async () => {
    for (const leave of [() => fireEvent.click(screen.getByRole("button", { name: "leave" })), () => fire("accountDisconnected")]) {
      vi.clearAllMocks();
      results.length = 0;
      await connect();
      const wait = later<object>();
      provider.requestVerifiablePresentation.mockReturnValueOnce(wait.promise);
      start();
      await waitFor(() => expect(provider.requestVerifiablePresentation).toHaveBeenCalledOnce());
      leave();
      await screen.findByText("account: none");
      const message = toast();
      wait.resolve({ made: "up" });
      await settle();
      expect(results).toEqual([false]);
      expect(api.prove).not.toHaveBeenCalled();
      expect(toast()).toBe(message);
    }
  });

  it("says nothing about proving when no proof was under way, or once it has finished", async () => {
    await connect();
    await prove(true);
    fire("accountChanged", OTHER);
    expect(toast()).toMatch(/switched accounts/);
    expect(toast()).not.toMatch(/proving/);
  });
});

describe("a claim refused by a bounty's filter", () => {
  it("links to your own record in the app, whatever address the answer gives", async () => {
    await connect();
    api.act.mockRejectedValueOnce(new ApiError(403, "bounty 1 is only for: 18+", { missing: ["age-18"], proofUrl: "https://evil.example/" }));
    fireEvent.click(screen.getByRole("button", { name: "claim" }));
    const link = await screen.findByRole("link", { name: "Prove it" });
    expect(link.getAttribute("href")).toBe("#/me");
    expect(document.body.innerHTML).not.toContain("evil.example");
  });

  it("shows no link for other refusals", async () => {
    await connect();
    api.act.mockRejectedValueOnce(new ApiError(409, "the deadline has passed", {}));
    fireEvent.click(screen.getByRole("button", { name: "claim" }));
    await screen.findByText("the deadline has passed");
    expect(screen.queryByRole("link", { name: "Prove it" })).toBeNull();
  });
});
