/** Test-only bridge: jose is owned by @ocmgr/auth, not the API application. */
export { decodeJwt, exportJWK, generateKeyPair, SignJWT } from 'jose';
