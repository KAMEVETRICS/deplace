import { CIS4, VerifiablePresentation, getPublicData, verifyPresentation, type ConcordiumGRPCClient, type CredentialWithMetadata, type Web3IdProofRequest } from "@concordium/web-sdk";
import { TESTNET_COMPANY_IDPS } from "../identity/account.js";
import { InvalidPresentation, type PresentationChain } from "../identity/proofs.js";
import { isTransient } from "./grpc.js";

/** For example did:ccd:testnet:cred:<credId>. Web3 ID credentials have another form. */
const ACCOUNT_DID = /^did:ccd:([a-z]+):cred:([0-9a-f]{96})$/i;
const ISSUER_DID = /^did:ccd:[a-z]+:idp:(\d{1,10})$/i;

/**
 * Whether a failed lookup of a presentation's public data means the presentation is bad. The SDK
 * mixes the two: gRPC errors carry a code (NOT_FOUND: no such credential), and its own
 * plain Errors report mismatches. Anything else counts as a check that couldn't be done.
 */
function isBadProof(e: unknown): boolean {
  if (isTransient(e)) return false;
  const code = (e as { code?: unknown } | null)?.code;
  if (code !== undefined) return code === "NOT_FOUND" || code === 5;
  return e instanceof Error && e.constructor === Error;
}

/** Verifies wallet presentations with Concordium's SDK and the node. Nothing it reads is logged. */
export function chainPresentations(client: ConcordiumGRPCClient): PresentationChain {
  return {
    async personalIssuers() {
      const issuers: number[] = [];
      for await (const ip of client.getIdentityProviders()) if (!TESTNET_COMPANY_IDPS.includes(ip.ipIdentity)) issuers.push(ip.ipIdentity);
      return issuers;
    },

    async check(presentationJson) {
      let presentation: VerifiablePresentation;
      let shapes: { kind: "account" | "web3"; issuer: number }[];
      try {
        presentation = VerifiablePresentation.fromString(presentationJson);
        shapes = presentation.verifiableCredential.map((vc) => {
          const issuer = ISSUER_DID.exec(vc.issuer)?.[1];
          return ACCOUNT_DID.test(vc.credentialSubject.id) && issuer !== undefined ? { kind: "account", issuer: Number(issuer) } : { kind: "web3", issuer: -1 };
        });
      } catch {
        throw new InvalidPresentation();
      }
      // Only one account credential is ever accepted, so nothing else is worth looking up: a
      // Web3 ID credential would have the board call a contract its sender picked.
      if (shapes.length !== 1 || shapes[0]!.kind !== "account") throw new InvalidPresentation();

      const globalContext = await client.getCryptographicParameters();
      let data: CredentialWithMetadata[];
      try {
        data = await getPublicData(client, "Testnet", presentation);
      } catch (e) {
        if (isBadProof(e)) throw new InvalidPresentation();
        throw e;
      }
      let request: Web3IdProofRequest;
      try {
        request = verifyPresentation(
          presentation,
          globalContext,
          data.map((x) => x.inputs),
        );
      } catch {
        throw new InvalidPresentation();
      }
      return {
        challenge: request.challenge,
        credentials: request.credentialStatements.map((s, i) => {
          const did = ACCOUNT_DID.exec(s.id);
          if (!did) throw new InvalidPresentation();
          return {
            network: did[1]!.toLowerCase(),
            credId: did[2]!.toLowerCase(),
            issuer: shapes[i]!.issuer,
            kind: shapes[i]!.kind,
            active: data[i]!.status === CIS4.CredentialStatus.Active,
            statement: s.statement,
          };
        }),
      };
    },
  };
}
