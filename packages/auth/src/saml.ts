import { X509Certificate } from 'node:crypto';
import { egressFetch, readBytesBounded } from '@ocmgr/egress';
import { DOMParser } from '@xmldom/xmldom';
import { oidcEndpointAllowed, SsoError } from './sso.js';

export const SAML_METADATA_LIMIT = 100 * 1024;
export const EMAIL_NAME_ID = 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress';
const MD = 'urn:oasis:names:tc:SAML:2.0:metadata';
const DS = 'http://www.w3.org/2000/09/xmldsig#';
const BINDING = 'urn:oasis:names:tc:SAML:2.0:bindings:';
export interface SamlManual {
  entryPoint: string;
  idpEntityId: string;
  certificate: string;
}
export interface SamlProviderInput {
  protocol: 'saml';
  metadataUrl?: string;
  metadataXml?: string;
  manual?: SamlManual;
  refreshMetadata?: boolean;
  enabled?: boolean;
  requireSso?: boolean;
  displayName?: string | null;
  emailAttribute?: string;
  domain?: string;
}
export interface SamlCertificate {
  fingerprint: string;
  expiresAt: string;
  expiresSoon: boolean;
}
export function samlCertificate(pem: string, now = Date.now()): SamlCertificate {
  try {
    const cert = new X509Certificate(pem);
    const expiry = Date.parse(cert.validTo);
    if (expiry <= now) throw new Error('expired');
    if (Date.parse(cert.validFrom) > now) throw new Error('not yet valid');
    return {
      fingerprint: cert.fingerprint256,
      expiresAt: new Date(expiry).toISOString(),
      expiresSoon: expiry - now < 30 * 24 * 60 * 60 * 1000,
    };
  } catch {
    throw new SsoError(
      'CONFIG',
      'The IdP signing certificate is invalid, expired or not yet valid.',
    );
  }
}
function endpoint(value: string, testOrigin?: string) {
  if (!oidcEndpointAllowed(value, testOrigin) || new URL(value).hash)
    throw new SsoError('CONFIG', 'SAML endpoints require public HTTPS destinations.');
  return value;
}
export function parseSamlMetadata(xml: string, testOrigin?: string) {
  if (Buffer.byteLength(xml, 'utf8') > SAML_METADATA_LIMIT)
    throw new SsoError('CONFIG', 'SAML metadata exceeds 100 KiB.');
  if (/<!\s*(?:DOCTYPE|ENTITY)/i.test(xml))
    throw new SsoError('CONFIG', 'SAML metadata must not contain a DOCTYPE or entities.');
  try {
    const doc = new DOMParser({
      onError: () => {
        throw new Error('Invalid XML');
      },
    }).parseFromString(xml, 'text/xml');
    const entities = doc.getElementsByTagNameNS('*', 'EntityDescriptor');
    const entity = entities.item(0);
    if (
      entities.length !== 1 ||
      !entity ||
      entity.namespaceURI !== MD ||
      entity !== doc.documentElement
    )
      throw new Error('Use metadata for exactly one EntityDescriptor.');
    const idpEntityId = entity.getAttribute('entityID')?.trim();
    if (!idpEntityId) throw new Error('IdP entity ID is required.');
    const descriptors = entity.getElementsByTagNameNS(MD, 'IDPSSODescriptor');
    const descriptor = descriptors.item(0);
    if (
      descriptors.length !== 1 ||
      !descriptor ||
      descriptor.parentNode !== entity ||
      !descriptor
        .getAttribute('protocolSupportEnumeration')
        ?.split(/\s+/)
        .includes('urn:oasis:names:tc:SAML:2.0:protocol')
    )
      throw new Error('One SAML 2.0 IdP descriptor is required.');
    const services = Array.from(descriptor.getElementsByTagNameNS(MD, 'SingleSignOnService'))
      .filter((node) => node.parentNode === descriptor)
      .filter((node) =>
        [`${BINDING}HTTP-Redirect`, `${BINDING}HTTP-POST`].includes(
          node.getAttribute('Binding') ?? '',
        ),
      )
      .map((node) => ({
        binding: node.getAttribute('Binding') as string,
        location: endpoint(node.getAttribute('Location') ?? '', testOrigin),
      }));
    const service = services.find((s) => s.binding === `${BINDING}HTTP-Redirect`) ?? services[0];
    if (!service) throw new Error('An HTTPS HTTP-Redirect or HTTP-POST SSO service is required.');
    const certificates = Array.from(descriptor.getElementsByTagNameNS(MD, 'KeyDescriptor'))
      .filter(
        (node) =>
          node.parentNode === descriptor &&
          (!node.hasAttribute('use') || node.getAttribute('use') === 'signing'),
      )
      .flatMap((node) => Array.from(node.getElementsByTagNameNS(DS, 'X509Certificate')))
      .map(
        (node) =>
          `-----BEGIN CERTIFICATE-----\n${(node.textContent ?? '').replace(/\s/g, '')}\n-----END CERTIFICATE-----`,
      );
    if (!certificates.length) throw new Error('At least one signing certificate is required.');
    return {
      idpEntityId,
      entryPoint: service.location,
      binding: service.binding,
      certificates,
      certificateInfo: certificates.map((cert) => samlCertificate(cert)),
    };
  } catch (error) {
    if (error instanceof SsoError) throw error;
    throw new SsoError('CONFIG', error instanceof Error ? error.message : 'Invalid SAML metadata.');
  }
}
/** Pass only validated fields to the plugin, so XML parser differences cannot
 * introduce an unreviewed endpoint or signing key. Keep source XML separately. */
export function normalizedSamlMetadata(metadata: {
  idpEntityId: string;
  entryPoint: string;
  binding: string;
  certificates: string[];
}): string {
  const escapeXml = (value: string) =>
    value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  const keys = metadata.certificates
    .map((pem) => {
      const cert = new X509Certificate(pem).raw.toString('base64');
      return `<KeyDescriptor use="signing"><KeyInfo xmlns="${DS}"><X509Data><X509Certificate>${cert}</X509Certificate></X509Data></KeyInfo></KeyDescriptor>`;
    })
    .join('');
  return `<EntityDescriptor xmlns="${MD}" entityID="${escapeXml(metadata.idpEntityId)}"><IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">${keys}<SingleSignOnService Binding="${escapeXml(metadata.binding)}" Location="${escapeXml(metadata.entryPoint)}"/></IDPSSODescriptor></EntityDescriptor>`;
}
/** The plugin trusts the keys declared in saved metadata. A key that has
 * since expired must drop out even when a second rollover key remains valid. */
export function currentSamlConfig(serialized: string, now = Date.now()): string {
  const config = JSON.parse(serialized);
  const expired = new Set<string>(
    (config.certificateInfo as SamlCertificate[])
      .filter((cert) => Date.parse(cert.expiresAt) <= now)
      .map((cert) => cert.fingerprint),
  );
  if (!expired.size) return serialized;
  // The normalised document contains one certificate per key.
  const doc = new DOMParser().parseFromString(config.idpMetadata.metadata, 'text/xml');
  for (const key of Array.from(doc.getElementsByTagNameNS(MD, 'KeyDescriptor'))) {
    const body = key.getElementsByTagNameNS(DS, 'X509Certificate').item(0)?.textContent ?? '';
    const fingerprint = new X509Certificate(Buffer.from(body, 'base64')).fingerprint256;
    if (expired.has(fingerprint)) key.parentNode?.removeChild(key);
  }
  config.idpMetadata.metadata = doc.toString();
  return JSON.stringify(config);
}

export function manualSamlMetadata(manual: SamlManual): string {
  samlCertificate(manual.certificate);
  return normalizedSamlMetadata({
    ...manual,
    binding: `${BINDING}HTTP-Redirect`,
    certificates: [manual.certificate],
  });
}
export function samlTransport(testOrigin?: string) {
  const publicFetch = egressFetch('deny');
  return async (value: string): Promise<string> => {
    endpoint(value, testOrigin);
    const url = new URL(value);
    const local =
      process.env.NODE_ENV === 'test' && url.hostname === '127.0.0.1' && url.origin === testOrigin;
    const signal = AbortSignal.timeout(10_000);
    try {
      const response = await (local ? fetch : publicFetch)(url, { redirect: 'error', signal });
      if (!response.ok) throw new Error();
      return (await readBytesBounded(response, { maxBytes: SAML_METADATA_LIMIT, signal })).toString(
        'utf8',
      );
    } catch {
      throw new SsoError(
        'CONFIG',
        'SAML metadata fetch failed. Use public HTTPS, no redirects, and at most 100 KiB.',
      );
    }
  };
}
export function samlSp(publicUrl: string, providerId: string) {
  const base = `${publicUrl.replace(/\/$/, '')}/auth/sso/saml2/sp`;
  const metadataUrl = `${base}/metadata?providerId=${encodeURIComponent(providerId)}`;
  return {
    acsUrl: `${base}/acs/${providerId}`,
    entityId: metadataUrl,
    metadataUrl,
    nameIdFormat: EMAIL_NAME_ID,
  };
}
const STRONG_SIGNATURES = new Set([
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha384',
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha512',
  'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256',
  'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha384',
  'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha512',
]);
const STRONG_DIGESTS = new Set([
  'http://www.w3.org/2001/04/xmlenc#sha256',
  'http://www.w3.org/2001/04/xmldsig-more#sha384',
  'http://www.w3.org/2001/04/xmlenc#sha512',
]);
/**
 * Whether a posted SAMLResponse uses anything but SHA-256 or stronger.
 *
 * The plugin's `algorithms.onDeprecated` only reads `sigAlg`, which samlify
 * fills for the HTTP-Redirect binding; a POSTed response carries its algorithm
 * inside `ds:SignatureMethod` and passes unchecked. So read every
 * SignatureMethod and DigestMethod before samlify does and refuse the response
 * unless all of them are on the allow-list. Unparseable input is refused too:
 * samlify would refuse it anyway, and this check must not fail open.
 */
export function samlWeakAlgorithm(encoded: string): boolean {
  try {
    if (encoded.length > 262144) return true;
    const xml = Buffer.from(encoded, 'base64').toString('utf8');
    if (/<!\s*(?:DOCTYPE|ENTITY)/i.test(xml)) return true;
    const doc = new DOMParser({
      onError: () => {
        throw new Error('Invalid XML');
      },
    }).parseFromString(xml, 'text/xml');
    const algorithms = (name: string) =>
      Array.from(doc.getElementsByTagNameNS(DS, name)).map((n) => n.getAttribute('Algorithm'));
    return (
      algorithms('SignatureMethod').some((a) => !a || !STRONG_SIGNATURES.has(a)) ||
      algorithms('DigestMethod').some((a) => !a || !STRONG_DIGESTS.has(a))
    );
  } catch {
    return true;
  }
}
export function acceptsSamlIdentity(domain: string, email: string): string | null {
  if (!email || !/^[^@\s]+@[^@\s]+$/u.test(email)) return 'MISSING_SSO_EMAIL';
  return email.split('@')[1]?.toLowerCase() === domain ? null : 'SSO_DOMAIN_MISMATCH';
}
export function isSsoCallback(path?: string): boolean {
  return (
    !!path &&
    (/^\/sso\/callback(?:\/[^/]+)?$/.test(path) || /^\/sso\/saml2\/sp\/acs\/[^/]+$/.test(path))
  );
}
