import { describe, expect, it } from "vitest";
import { AccountAddress, CcdAmount, SequenceNumber, Transaction, TransactionExpiry, VerifiablePresentation } from "@concordium/web-sdk";
import type { WalletApi } from "@concordium/browser-wallet-api-helpers";
import type { Prepared } from "../src/types.js";
import { requestProof, sendPrepared, signChallenge } from "../src/wallet.js";

const addr = (fill: number) => AccountAddress.fromBuffer(new Uint8Array(32).fill(fill).buffer);
const me = addr(1);

/** A sponsored transfer, as the board prepares one for the person to sign. */
function sponsoredTransfer(): Prepared {
  const tx = Transaction.transfer({ amount: CcdAmount.fromMicroCcd(1n), toAddress: addr(2) })
    .addMetadata({ sender: me, nonce: SequenceNumber.create(1), expiry: TransactionExpiry.futureMinutes(5) })
    .addSponsor(addr(3))
    .build();
  return { txJson: Transaction.toJSONString(tx), feeSponsored: true, sender: me.address, expiresAt: 0 };
}

/** Concordium Wallet for Web refusing every request the way its page API does: `throw new Error(response.message)`. */
const refusing = (message: string) =>
  ({
    sendSponsoredTransaction: async () => {
      throw new Error(message);
    },
    signMessage: async () => {
      throw new Error(message);
    },
  }) as unknown as WalletApi;

describe("identity proofs", () => {
  // Made up: it has the right parts, but proves nothing.
  const MADE_UP = { presentationContext: "ab".repeat(32), proof: { created: "2026-11-30T00:00:00.000Z", proofValue: [], type: "ConcordiumWeakLinkingProofV1" }, type: "VerifiablePresentation", verifiableCredential: [] };
  const answering = (value: unknown) => ({ requestVerifiablePresentation: async () => value }) as unknown as WalletApi;

  it("turns the wallet's answer into text the SDK reads back, whether it's the SDK's own object or a plain one", async () => {
    const own = VerifiablePresentation.fromString(JSON.stringify(MADE_UP));
    for (const answer of [own, MADE_UP]) {
      const text = await requestProof(answering(answer), "ab", []);
      expect(JSON.parse(text)).toEqual(MADE_UP);
      expect(VerifiablePresentation.fromString(JSON.parse(JSON.stringify({ text })).text)).toEqual(own);
    }
  });

  it("keeps large numbers exact", async () => {
    const big = VerifiablePresentation.fromString(JSON.stringify(MADE_UP).replace('"verifiableCredential":[]', '"verifiableCredential":[{"n":9007199254740993}]'));
    expect(await requestProof(answering(big), "ab", [])).toContain("9007199254740993");
  });
});

describe("wallet requests", () => {
  it("tells the person to unlock the wallet when it answers 'Site is not whitelisted'", async () => {
    await expect(sendPrepared(refusing("Site is not whitelisted"), me.address, sponsoredTransfer(), null)).rejects.toThrow(/Unlock the wallet/);
  });

  it("gives the same advice when the refusal comes while signing in", async () => {
    await expect(signChallenge(refusing("Site is not whitelisted"), me.address, "Deplace/v1/login:n1")).rejects.toThrow(/Unlock the wallet/);
  });

  it("passes any other refusal through as the wallet worded it", async () => {
    await expect(sendPrepared(refusing("User rejected the request"), me.address, sponsoredTransfer(), null)).rejects.toThrow("User rejected the request");
  });
});
