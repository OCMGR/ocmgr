/** Test-only keys and a loopback IdP. No real credentials or external services. */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inflateRawSync } from 'node:zlib';
import samlify from 'samlify';
import { SignedXml } from 'xml-crypto';
import { EMAIL_NAME_ID } from '../src/saml.js';

export const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/saml/${name}.pem`, import.meta.url), 'utf8');
const REDIRECT = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect';
const escapeXml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
export function idpMetadata(
  origin = 'https://idp.acme.test',
  cert = fixture('idp-cert'),
  binding = REDIRECT,
) {
  return samlify
    .IdentityProvider({
      entityID: 'https://idp.acme.test/entity',
      signingCert: cert,
      wantAuthnRequestsSigned: false,
      singleSignOnService: [{ Binding: binding, Location: `${origin}/sso` }],
      nameIDFormat: [EMAIL_NAME_ID],
    })
    .getMetadata();
}
export interface ResponseOptions {
  email?: string;
  nameId?: string;
  emailAttribute?: string;
  unsigned?: boolean;
  wrongCert?: boolean;
  audience?: string;
  destination?: string;
  /** How long ago the assertion's validity ended. */
  expiredMs?: number;
  missingTimestamps?: boolean;
  sha1?: boolean;
  idpInitiated?: boolean;
  assertionSigned?: boolean;
  assertionId?: string;
}
export async function samlResponse(
  spMetadata: string,
  start: { url: string; samlPost?: { SAMLRequest: string; RelayState: string } },
  opts: ResponseOptions = {},
) {
  const url = new URL(start.url);
  const request = start.samlPost
    ? Buffer.from(start.samlPost.SAMLRequest, 'base64').toString()
    : inflateRawSync(Buffer.from(url.searchParams.get('SAMLRequest') ?? '', 'base64')).toString();
  const requestId = /\bID="([^"]+)"/.exec(request)?.[1];
  if (!requestId) throw new Error('No AuthnRequest ID');
  const sp = samlify.ServiceProvider({ metadata: spMetadata, wantMessageSigned: false });
  const idp = samlify.IdentityProvider({ metadata: idpMetadata(), privateKey: fixture('idp-key') });
  const entity = sp.entityMeta.getEntityID();
  const acs = sp.entityMeta.getAssertionConsumerService('post') as string;
  const email = opts.email ?? 'person@acme.test';
  const nameId = opts.nameId ?? email;
  const id = `_${randomUUID()}`;
  const now = new Date().toISOString();
  const end = new Date(
    Date.now() + (opts.expiredMs === undefined ? 300000 : -opts.expiredMs),
  ).toISOString();
  const responseTo = opts.idpInitiated ? '' : ` InResponseTo="${requestId}"`;
  const attributes = opts.emailAttribute
    ? `<saml:AttributeStatement><saml:Attribute Name="${escapeXml(opts.emailAttribute)}"><saml:AttributeValue>${escapeXml(email)}</saml:AttributeValue></saml:Attribute></saml:AttributeStatement>`
    : '';
  const raw = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${id}" Version="2.0" IssueInstant="${now}" Destination="${escapeXml(opts.destination ?? acs)}"${responseTo}><saml:Issuer>https://idp.acme.test/entity</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status><saml:Assertion ID="${opts.assertionId ?? `_${randomUUID()}`}" Version="2.0" IssueInstant="${now}"><saml:Issuer>https://idp.acme.test/entity</saml:Issuer><saml:Subject><saml:NameID Format="${EMAIL_NAME_ID}">${escapeXml(nameId)}</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData${responseTo} Recipient="${escapeXml(acs)}" NotOnOrAfter="${end}"/></saml:SubjectConfirmation></saml:Subject><saml:Conditions${opts.missingTimestamps ? '' : ` NotBefore="${new Date(Date.now() - 7200000).toISOString()}" NotOnOrAfter="${end}"`}><saml:AudienceRestriction><saml:Audience>${escapeXml(opts.audience ?? entity)}</saml:Audience></saml:AudienceRestriction></saml:Conditions><saml:AuthnStatement AuthnInstant="${now}" SessionIndex="_${randomUUID()}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>${attributes}</saml:Assertion></samlp:Response>`;
  let encoded: string;
  if (opts.unsigned) encoded = Buffer.from(raw).toString('base64');
  else if (opts.wrongCert || opts.sha1 || opts.assertionSigned) {
    const signer = new SignedXml({
      privateKey: fixture(opts.wrongCert ? 'other-key' : 'idp-key'),
      publicCert: fixture(opts.wrongCert ? 'other-cert' : 'idp-cert'),
      canonicalizationAlgorithm: 'http://www.w3.org/2001/10/xml-exc-c14n#',
      signatureAlgorithm: opts.sha1
        ? 'http://www.w3.org/2000/09/xmldsig#rsa-sha1'
        : 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
    });
    const node = opts.assertionSigned
      ? "/*[local-name()='Response']/*[local-name()='Assertion']"
      : "/*[local-name()='Response']";
    signer.addReference({
      xpath: node,
      transforms: [
        'http://www.w3.org/2000/09/xmldsig#enveloped-signature',
        'http://www.w3.org/2001/10/xml-exc-c14n#',
      ],
      digestAlgorithm: opts.sha1
        ? 'http://www.w3.org/2000/09/xmldsig#sha1'
        : 'http://www.w3.org/2001/04/xmlenc#sha256',
    });
    signer.computeSignature(raw, {
      prefix: 'ds',
      location: { reference: `${node}/*[local-name()='Issuer']`, action: 'after' },
    });
    encoded = Buffer.from(signer.getSignedXml()).toString('base64');
  } else {
    const response = await idp.createLoginResponse(
      sp,
      { extract: { request: { id: requestId } } },
      'post',
      { email },
      { customTagReplacement: () => ({ id, context: raw }) },
    );
    encoded = response.context;
  }
  return {
    acs,
    SAMLResponse: encoded,
    RelayState: opts.idpInitiated
      ? ''
      : (start.samlPost?.RelayState ?? url.searchParams.get('RelayState') ?? ''),
  };
}
export async function mockSamlIdp() {
  let origin = '';
  let xml = '';
  const server = createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: `${origin}/metadata` });
      res.end();
      return;
    }
    res.setHeader('content-type', 'application/samlmetadata+xml');
    res.end(req.url === '/large' ? 'x'.repeat(102401) : xml);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  xml = idpMetadata(origin);
  return {
    origin,
    get xml() {
      return xml;
    },
    setXml(value: string) {
      xml = value;
    },
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}
