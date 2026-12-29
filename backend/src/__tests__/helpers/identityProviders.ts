import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import { SignedXml } from "xml-crypto";

/**
 * The other side of signing in elsewhere, for tests: Google's authorization and
 * token endpoints, and a company's SAML identity provider that signs what it
 * says. Written from the specifications, with nothing of Better Auth's.
 */

// --- Google ------------------------------------------------------------------

export type GooglePerson = { sub: string; email: string; email_verified?: boolean; name?: string };

/** Stands in for Google in this process's `fetch`. What it did not hand out, it refuses. */
export function fakeGoogle(client: { id: string; secret: string; redirectUri: string }) {
  const granted = new Map<string, { person: GooglePerson; challenge: string }>();
  const real = globalThis.fetch;
  const requests: string[] = [];
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!/^https:\/\/[^/]*google[^/]*\.com\//.test(url)) return real(input, init);
    requests.push(url);
    if (url !== "https://oauth2.googleapis.com/token") return answer(404, {});
    const form = new URLSearchParams(String(init?.body));
    const grant = granted.get(form.get("code") ?? "");
    granted.delete(form.get("code") ?? "");
    const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
    const right = grant && grant.challenge === challenge && form.get("client_id") === client.id
      && form.get("client_secret") === client.secret && form.get("redirect_uri") === client.redirectUri;
    if (!right) return answer(400, { error: "invalid_grant" });
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: "https://accounts.google.com", aud: client.id, iat: now, exp: now + 3600, email_verified: true, ...grant.person };
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    return answer(200, {
      access_token: "google-access-token", expires_in: 3600, token_type: "Bearer", scope: "openid email profile",
      id_token: `${part({ alg: "RS256", kid: "test" })}.${part(claims)}.c2ln`,
    });
  };
  return {
    requests,
    /** Somebody chooses an account at the address the app sent them to. What Google adds to the address it sends them back to. */
    consent(startUrl: string, person: GooglePerson): string {
      const { origin, pathname, searchParams } = new URL(startUrl);
      if (origin + pathname !== "https://accounts.google.com/o/oauth2/v2/auth") throw new Error(`Not Google's address: ${startUrl}`);
      if (searchParams.get("redirect_uri") !== client.redirectUri) throw new Error("redirect_uri_mismatch");
      if (searchParams.get("code_challenge_method") !== "S256") throw new Error("Without PKCE");
      const code = randomUUID();
      granted.set(code, { person, challenge: searchParams.get("code_challenge")! });
      return `?${new URLSearchParams({ state: searchParams.get("state")!, code, scope: "email profile openid" })}`;
    },
    cancel: (startUrl: string) => `?${new URLSearchParams({ state: new URL(startUrl).searchParams.get("state")!, error: "access_denied" })}`,
    restore: () => void (globalThis.fetch = real),
  };
}

// --- A company's login ---------------------------------------------------------

const P = "urn:oasis:names:tc:SAML:2.0:protocol";
const A = "urn:oasis:names:tc:SAML:2.0:assertion";
const EMAIL = "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress";
const SHA256 = { signature: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256", digest: "http://www.w3.org/2001/04/xmlenc#sha256" };
const SHA1 = { signature: "http://www.w3.org/2000/09/xmldsig#rsa-sha1", digest: "http://www.w3.org/2000/09/xmldsig#sha1" };

function selfSigned(): { key: string; cert: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "mike-test-idp-"));
  try {
    const [key, cert] = [path.join(dir, "key.pem"), path.join(dir, "cert.pem")];
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=test-idp", "-keyout", key, "-out", cert], { stdio: "ignore" });
    return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export type AssertionChanges = {
  /** Who it says is there. */
  nameId?: string;
  audience?: string;
  recipient?: string;
  /** False leaves it out: nobody asked. */
  inResponseTo?: string | false;
  assertionId?: string;
  notOnOrAfter?: Date;
  attributes?: Record<string, string>;
  sign?: "assertion" | "response" | "nothing";
  sha1?: boolean;
  /** Done to the XML once it is signed. */
  tamper?: (xml: string) => string;
};

export function fakeCompany(entityId = `https://idp.${randomUUID().slice(0, 8)}.test/metadata`) {
  const { key, cert } = selfSigned();
  const ssoUrl = new URL("/sso", entityId).toString();
  const bare = cert.replace(/-----[^-]+-----|\s/g, "");
  const metadata = `<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${entityId}"><IDPSSODescriptor WantAuthnRequestsSigned="false" protocolSupportEnumeration="${P}"><KeyDescriptor use="signing"><KeyInfo xmlns="http://www.w3.org/2000/09/xmldsig#"><X509Data><X509Certificate>${bare}</X509Certificate></X509Data></KeyInfo></KeyDescriptor><NameIDFormat>${EMAIL}</NameIDFormat><SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${ssoUrl}"/></IDPSSODescriptor></EntityDescriptor>`;

  /** What the app asked for, by the address it sent the browser to. */
  function request(startUrl: string) {
    const url = new URL(startUrl);
    if (url.origin + url.pathname !== ssoUrl) throw new Error(`Not this company's address: ${startUrl}`);
    const xml = inflateRawSync(Buffer.from(url.searchParams.get("SAMLRequest")!, "base64")).toString();
    const one = (pattern: RegExp) => pattern.exec(xml)?.[1] ?? "";
    return {
      id: one(/\sID="([^"]+)"/), acs: one(/AssertionConsumerServiceURL="([^"]+)"/), audience: one(/<(?:\w+:)?Issuer[^>]*>([^<]+)</),
      relayState: url.searchParams.get("RelayState")!,
    };
  }

  function sign(xml: string, what: "Assertion" | "Response", { signature, digest }: typeof SHA256): string {
    const signer = new SignedXml({
      privateKey: key, publicCert: cert, signatureAlgorithm: signature, canonicalizationAlgorithm: "http://www.w3.org/2001/10/xml-exc-c14n#",
    });
    signer.addReference({
      xpath: `//*[local-name(.)='${what}']`, digestAlgorithm: digest,
      transforms: ["http://www.w3.org/2000/09/xmldsig#enveloped-signature", "http://www.w3.org/2001/10/xml-exc-c14n#"],
    });
    signer.computeSignature(xml, { location: { reference: `//*[local-name(.)='${what}']/*[local-name(.)='Issuer']`, action: "after" } });
    return signer.getSignedXml();
  }

  /** The person at `email` logs in there. What their browser posts to the app. */
  function logIn(startUrl: string, email: string, changes: AssertionChanges = {}) {
    const asked = request(startUrl);
    const now = Date.now();
    const at = (offset: number) => new Date(now + offset).toISOString();
    const recipient = changes.recipient ?? asked.acs;
    const reply = changes.inResponseTo === false ? "" : ` InResponseTo="${changes.inResponseTo ?? asked.id}"`;
    const until = (changes.notOnOrAfter ?? new Date(now + 300_000)).toISOString();
    const attributes = Object.entries(changes.attributes ?? {})
      .map(([name, value]) => `<saml:Attribute Name="${name}"><saml:AttributeValue>${value}</saml:AttributeValue></saml:Attribute>`).join("");
    const xml = `<samlp:Response xmlns:samlp="${P}" xmlns:saml="${A}" ID="_${randomUUID()}" Version="2.0" IssueInstant="${at(0)}" Destination="${recipient}"${reply}><saml:Issuer>${entityId}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status><saml:Assertion ID="${changes.assertionId ?? `_${randomUUID()}`}" Version="2.0" IssueInstant="${at(0)}"><saml:Issuer>${entityId}</saml:Issuer><saml:Subject><saml:NameID Format="${EMAIL}">${changes.nameId ?? email}</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData NotOnOrAfter="${until}" Recipient="${recipient}"${reply}/></saml:SubjectConfirmation></saml:Subject><saml:Conditions NotBefore="${at(-60_000)}" NotOnOrAfter="${until}"><saml:AudienceRestriction><saml:Audience>${changes.audience ?? asked.audience}</saml:Audience></saml:AudienceRestriction></saml:Conditions><saml:AuthnStatement AuthnInstant="${at(0)}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>${attributes && `<saml:AttributeStatement>${attributes}</saml:AttributeStatement>`}</saml:Assertion></samlp:Response>`;
    const how = changes.sign ?? "assertion";
    const signed = how === "nothing" ? xml : sign(xml, how === "assertion" ? "Assertion" : "Response", changes.sha1 ? SHA1 : SHA256);
    const sent = changes.tamper ? changes.tamper(signed) : signed;
    return { acs: asked.acs, form: { SAMLResponse: Buffer.from(sent).toString("base64"), RelayState: asked.relayState } };
  }

  return { entityId, ssoUrl, metadata, request, logIn };
}
