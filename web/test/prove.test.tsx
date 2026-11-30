// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const ME = "4jKZns1aveRVjBmGrvTp9ovsptBMktCJgoZ3zC5XTRsVrqjyuF";
const { api, provider, ApiError } = vi.hoisted(() => {
  class ApiError extends Error {
    constructor(
      readonly status: number,
      message: string,
      readonly data: Record<string, unknown>,
    ) {
      super(message);
    }
  }
  const provider = { on: () => provider, removeListener: () => provider, requestVerifiablePresentation: vi.fn() };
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
  return { api, provider, ApiError };
});
vi.mock("../src/api.js", () => ({ api, ApiError, setToken: vi.fn() }));
vi.mock("../src/wallet.js", async (original) => ({
  ...(await original<typeof import("../src/wallet.js")>()), // the real requestProof
  connectWallet: vi.fn(async () => ({ provider, account: ME })),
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
      <button onClick={() => void s.connect()}>connect</button>
      <button onClick={() => void s.prove("age-18").then((ok) => results.push(ok))}>prove</button>
      <button onClick={() => void s.run("Claim", () => api.act())}>claim</button>
      <App />
    </div>
  );
}

beforeEach(async () => {
  results.length = 0;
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
