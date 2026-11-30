// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AUDIENCE_NOTICE, REGIONS, REGION_IDS } from "@deplace/shared/audience";

const ME = "4jKZns1aveRVjBmGrvTp9ovsptBMktCJgoZ3zC5XTRsVrqjyuF";
const OTHER = "3qedXEmjY43FLLSpB8tsFAc2gZsmydxd7V6vYh1QJhDbukYVoQ";

const { api, session } = vi.hoisted(() => ({
  api: { post: vi.fn(), act: vi.fn(), bounty: vi.fn(), bounties: vi.fn(), profile: vi.fn(), proofs: vi.fn(), work: vi.fn() },
  // One object for every render, like the real provider's stable values.
  session: {
    account: null as string | null,
    identity: null as { kind: string } | null,
    busy: false,
    config: { rewardToken: "EUDemo", decimals: 6 },
    names: {},
    learnNames: () => {},
    setToast: () => {},
    signOut: () => {},
    run: vi.fn(),
    prove: vi.fn(),
  },
}));
vi.mock("../src/api.js", () => ({ api, ApiError: class extends Error {} }));
vi.mock("../src/session.js", () => ({ useSession: () => session }));

const { BountyCard } = await import("../src/pages/Board.js");
const { BountyPage } = await import("../src/pages/BountyPage.js");
const { PostBounty } = await import("../src/pages/PostBounty.js");
const { Profile } = await import("../src/pages/Profile.js");

const stats = { posted: 0, paidAsPoster: 0, unpaid: 0, rejectedFinal: 0, noAward: 0, paidAsWorker: 0 };

function bounty(audience?: unknown, kind: "Exclusive" | "Contest" = "Exclusive") {
  const deadline = Date.now() + 3_600_000;
  return {
    id: "6",
    poster: OTHER,
    posterAgent: null,
    kind,
    specHash: "ab".repeat(32),
    reward: "5000000",
    funding: { type: "NotFunded" as const },
    deadline: String(deadline),
    status: { type: "Open" as const },
    rejections: 0,
    lastRejectedAt: null,
    entryCount: 0,
    created: "0",
    spec: { title: "T", description: "D", taskKind: "writing", input: {}, kind, reward: "5", rewardToken: "EUDemo", deadline, poster: OTHER, posterAgent: null, ...(audience === undefined ? {} : { audience }) } as never,
  };
}

beforeEach(() => {
  Object.assign(session, { account: ME, identity: { kind: "person" }, busy: false });
  api.post.mockResolvedValue({ prepared: { txJson: "{}", feeSponsored: true } });
  api.act.mockResolvedValue({ prepared: { txJson: "{}", feeSponsored: true } });
  api.profile.mockResolvedValue({ stats, identity: { kind: "person", idpName: "IP" }, link: "https://ccdexplorer.io/x", names: {} });
  api.bounties.mockResolvedValue({ bounties: [] });
  api.proofs.mockResolvedValue({ proofs: [] });
  session.run.mockImplementation(async (_label: string, fn: () => Promise<unknown>) => {
    await fn();
    return null;
  });
  session.prove.mockResolvedValue(true);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("choosing who can take a bounty", () => {
  function fillAndPost() {
    fireEvent.change(screen.getByLabelText(/^title/i), { target: { value: "T" } });
    fireEvent.click(screen.getByRole("button", { name: /^post/i }));
  }

  it("sends no audience key when nothing is chosen", async () => {
    render(<PostBounty />);
    fillAndPost();
    await waitFor(() => expect(api.post).toHaveBeenCalledOnce());
    expect(api.post.mock.calls[0]![0]).not.toHaveProperty("audience");
  });

  it("sends the chosen age and regions", async () => {
    render(<PostBounty />);
    const group = screen.getByRole("group", { name: "Who can take this" });
    fireEvent.change(within(group).getByLabelText(/minimum age/i), { target: { value: "21" } });
    fireEvent.click(within(group).getByRole("checkbox", { name: "Africa" }));
    fireEvent.click(within(group).getByRole("checkbox", { name: "European Union" }));
    fillAndPost();
    await waitFor(() => expect(api.post).toHaveBeenCalledOnce());
    expect(api.post.mock.calls[0]![0].audience).toEqual({ minAge: 21, regions: ["africa", "european-union"] });
  });

  it("sends no audience key once every choice is undone", async () => {
    render(<PostBounty />);
    const group = screen.getByRole("group", { name: "Who can take this" });
    const age = within(group).getByLabelText(/minimum age/i);
    fireEvent.change(age, { target: { value: "18" } });
    fireEvent.click(within(group).getByRole("checkbox", { name: "Asia" }));
    fireEvent.change(age, { target: { value: "" } });
    fireEvent.click(within(group).getByRole("checkbox", { name: "Asia" }));
    fillAndPost();
    await waitFor(() => expect(api.post).toHaveBeenCalledOnce());
    expect(api.post.mock.calls[0]![0]).not.toHaveProperty("audience");
  });

  it("offers every region", () => {
    render(<PostBounty />);
    const group = screen.getByRole("group", { name: "Who can take this" });
    for (const r of REGION_IDS) expect(within(group).getByRole("checkbox", { name: REGIONS[r].label })).toBeTruthy();
  });
});

describe("showing a filter", () => {
  const card = (audience?: unknown) => render(<BountyCard b={bounty(audience)} decimals={6} token="EUDemo" names={{}} />);

  it("labels a filtered card, and leaves an unfiltered one alone", () => {
    card({ minAge: 18, regions: ["european-union"] });
    expect(screen.getByText("18+ · European Union")).toBeTruthy();
    cleanup();
    card();
    expect(document.body.textContent).not.toMatch(/18\+|filter/i);
  });

  it("says when a filter can't be read, instead of breaking the page or showing it as open", () => {
    for (const bad of [null, { regions: ["germany"] }, "18+"]) {
      card(bad);
      expect(screen.getByText("Filter can't be read"), JSON.stringify(bad)).toBeTruthy();
      cleanup();
    }
  });

  it.each(["Exclusive", "Contest"] as const)("shows the public notice beside the button that takes a filtered bounty (%s)", async (kind) => {
    const b = bounty({ minAge: 18 }, kind);
    api.bounty.mockResolvedValue({ names: {}, bounty: b, spec: b.spec, submission: null, entries: [], events: [], posterProfile: { stats, identity: null }, links: { contract: "#", poster: "#", posterAgent: null } });
    render(<BountyPage id="6" />);
    const button = await screen.findByRole("button", { name: kind === "Exclusive" ? "Claim this bounty" : "Enter the contest" });
    const notice = screen.getByText(AUDIENCE_NOTICE);
    expect(button.getAttribute("aria-describedby")).toBe(notice.id);
    expect(notice.id).not.toBe("");
    expect(screen.getAllByText("18+").length).toBeGreaterThan(0);
  });

  it("shows no notice on an unfiltered bounty, or on work already claimed", async () => {
    const open = bounty();
    const mine = { ...bounty({ minAge: 18 }), status: { type: "Claimed" as const, worker: ME, agent: null } };
    for (const b of [open, mine]) {
      api.bounty.mockResolvedValue({ names: {}, bounty: b, spec: b.spec, submission: null, entries: [], events: [], posterProfile: { stats, identity: null }, links: { contract: "#", poster: "#", posterAgent: null } });
      render(<BountyPage id="6" />);
      await screen.findByRole("button", { name: /claim this bounty|submit/i });
      expect(screen.queryByText(AUDIENCE_NOTICE)).toBeNull();
      cleanup();
    }
  });
});

describe("what you've proved", () => {
  const heading = () => screen.queryByRole("heading", { name: "What you've proved" });

  it("shows only on your own record, and only for people", async () => {
    render(<Profile account={ME} />);
    expect(await screen.findByRole("heading", { name: "What you've proved" })).toBeTruthy();
    cleanup();

    render(<Profile account={OTHER} />);
    await screen.findByText("Public record");
    await screen.findByText("Bounties posted");
    expect(heading()).toBeNull();
    cleanup();

    session.identity = { kind: "company" };
    render(<Profile account={ME} />);
    await screen.findByText("Bounties posted");
    expect(heading()).toBeNull();
    expect(api.proofs).toHaveBeenCalledOnce(); // only for the first render
  });

  it("lists each proof with its expiry date", async () => {
    api.proofs.mockResolvedValue({ proofs: [{ preset: "region:asia", provedAt: 1, expiresAt: Date.UTC(2030, 11, 15) }] });
    render(<Profile account={ME} />);
    const item = await screen.findByRole("listitem", { name: "Lives in Asia" });
    expect(item.textContent).toMatch(/2030/);
  });

  it("says when the list couldn't be loaded", async () => {
    api.proofs.mockRejectedValue(new Error("no connection"));
    render(<Profile account={ME} />);
    expect(await screen.findByText(/no connection/)).toBeTruthy();
  });

  it("proves one preset per click, then reloads the list", async () => {
    render(<Profile account={ME} />);
    fireEvent.click(await screen.findByRole("button", { name: "Prove 18+" }));
    await waitFor(() => expect(api.proofs).toHaveBeenCalledTimes(2));
    expect(session.prove.mock.calls).toEqual([["age-18"]]);

    fireEvent.change(screen.getByLabelText("Region you live in"), { target: { value: "africa" } });
    expect(session.prove).toHaveBeenCalledOnce(); // choosing a region proves nothing by itself
    fireEvent.click(screen.getByRole("button", { name: "Prove region" }));
    await waitFor(() => expect(session.prove.mock.calls).toEqual([["age-18"], ["region:africa"]]));
  });

  it("picks no region for you", async () => {
    render(<Profile account={ME} />);
    expect(((await screen.findByLabelText("Region you live in")) as HTMLSelectElement).value).toBe("");
    expect((screen.getByRole("button", { name: "Prove region" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("says what the board sees, and which account an agent's owner uses", async () => {
    render(<Profile account={ME} />);
    const section = (await screen.findByRole("heading", { name: "What you've proved" })).closest("section")!;
    expect(section.textContent).toMatch(/board sees which statements you prove, but not your birth date or country/i);
    expect(section.textContent).toMatch(/agent.*account that owns its badge/i);
    expect(section.textContent).toMatch(/anyone who controls that agent can learn which filters you meet/i);
  });
});
