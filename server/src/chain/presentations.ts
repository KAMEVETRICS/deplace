import { isDeepStrictEqual } from "node:util";
import { CIS4, VerifiablePresentation, getPublicData, verifyPresentation, type ConcordiumGRPCClient, type CredentialWithMetadata, type Web3IdProofRequest } from "@concordium/web-sdk";
import { TESTNET_COMPANY_IDPS } from "../identity/account.js";
import { InvalidPresentation, plain, type ExpectedClaims, type PresentationChain } from "../identity/proofs.js";
import { isTransient } from "./grpc.js";

/**
 * A real presentation with one statement is under 5 KB, even for 64 countries. Verifying a large
 * one can block the whole server for many seconds, so anything over this isn't even parsed.
 */
export const MAX_PRESENTATION_BYTES = 16 * 1024;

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

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Reads a presentation and refuses it unless it's one account credential that claims exactly what
 * was asked. This costs almost nothing and needs no node. None of it is verified yet, so it can
 * only refuse. Only one account credential is ever accepted: a Web3 ID credential would also
 * have the board call a contract its sender picked.
 */
function readClaims(json: string, expected: ExpectedClaims): { presentation: VerifiablePresentation; issuer: number } {
  if (Buffer.byteLength(json) > MAX_PRESENTATION_BYTES) throw new InvalidPresentation();
  // Checked on the object the SDK verifies, so a JSON trick can't show the two of them different claims.
  let presentation: VerifiablePresentation;
  try {
    presentation = VerifiablePresentation.fromString(json);
  } catch {
    throw new InvalidPresentation();
  }
  const credentials: unknown = presentation.verifiableCredential;
  if (!Array.isArray(credentials) || credentials.length !== 1) throw new InvalidPresentation();
  const credential: unknown = credentials[0];
  const subject = isObject(credential) ? credential.credentialSubject : undefined;
  if (!isObject(credential) || !isObject(subject) || !isObject(subject.proof)) throw new InvalidPresentation();
  // The SDK treats any credential with commitments as a Web3 ID one.
  if (typeof subject.id !== "string" || !ACCOUNT_DID.test(subject.id) || subject.proof.commitments !== undefined) throw new InvalidPresentation();
  const issuer = typeof credential.issuer === "string" ? ISSUER_DID.exec(credential.issuer)?.[1] : undefined;
  if (issuer === undefined) throw new InvalidPresentation();
  if (presentation.presentationContext !== expected.challenge) throw new InvalidPresentation("challenge");
  if (!isDeepStrictEqual(plain(subject.statement), expected.statement)) throw new InvalidPresentation("statement");
  return { presentation, issuer: Number(issuer) };
}

/** Verifies wallet presentations with Concordium's SDK and the node. Nothing it reads is logged. */
export function chainPresentations(client: ConcordiumGRPCClient): PresentationChain {
  return {
    async personalIssuers() {
      const issuers: number[] = [];
      for await (const ip of client.getIdentityProviders()) if (!TESTNET_COMPANY_IDPS.includes(ip.ipIdentity)) issuers.push(ip.ipIdentity);
      return issuers;
    },

    async check(presentationJson, expected) {
      const { presentation, issuer } = readClaims(presentationJson, expected);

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
            issuer,
            kind: "account" as const,
            active: data[i]!.status === CIS4.CredentialStatus.Active,
            statement: s.statement,
          };
        }),
      };
    },
  };
}
