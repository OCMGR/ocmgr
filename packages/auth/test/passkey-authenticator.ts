/** A small, real ES256 authenticator. No WebAuthn verifier is mocked. */
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';

type Cbor = string | number | Buffer | Map<Cbor, Cbor>;
function header(major: number, length: number) {
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length < 256) return Buffer.from([(major << 5) | 24, length]);
  const bytes = Buffer.alloc(3);
  bytes[0] = (major << 5) | 25;
  bytes.writeUInt16BE(length, 1);
  return bytes;
}
export function cbor(value: Cbor): Buffer {
  if (typeof value === 'number') return header(value < 0 ? 1 : 0, value < 0 ? -1 - value : value);
  if (typeof value === 'string') {
    const bytes = Buffer.from(value);
    return Buffer.concat([header(3, bytes.length), bytes]);
  }
  if (Buffer.isBuffer(value)) return Buffer.concat([header(2, value.length), value]);
  return Buffer.concat([
    header(5, value.size),
    ...[...value].flatMap(([key, item]) => [cbor(key), cbor(item)]),
  ]);
}
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest();
export class VirtualPasskey {
  readonly keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  readonly id = randomBytes(32).toString('base64url');
  counter = 0;
  userHandle = '';
  publicKey() {
    const jwk = this.keys.publicKey.export({ format: 'jwk' });
    return cbor(
      new Map<Cbor, Cbor>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x ?? '', 'base64url')],
        [-3, Buffer.from(jwk.y ?? '', 'base64url')],
      ]),
    );
  }
  registration(
    options: { challenge: string; user: { id: string } },
    changes: { origin?: string; rpID?: string; uv?: boolean; rk?: boolean | null } = {},
  ): RegistrationResponseJSON {
    this.userHandle = options.user.id;
    const client = Buffer.from(
      JSON.stringify({
        type: 'webauthn.create',
        challenge: options.challenge,
        origin: changes.origin ?? 'https://ocmgr.test',
        crossOrigin: false,
      }),
    );
    const length = Buffer.alloc(2);
    length.writeUInt16BE(32);
    const authData = Buffer.concat([
      hash(changes.rpID ?? 'ocmgr.test'),
      Buffer.from([changes.uv === false ? 0x41 : 0x45]),
      Buffer.alloc(4),
      Buffer.alloc(16),
      length,
      Buffer.from(this.id, 'base64url'),
      this.publicKey(),
    ]);
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      clientExtensionResults: changes.rk === null ? {} : { credProps: { rk: changes.rk ?? true } },
      response: {
        clientDataJSON: client.toString('base64url'),
        attestationObject: cbor(
          new Map<Cbor, Cbor>([
            ['fmt', 'none'],
            ['authData', authData],
            ['attStmt', new Map()],
          ]),
        ).toString('base64url'),
        transports: ['internal'],
      },
    };
  }
  assertion(
    options: { challenge: string },
    changes: {
      origin?: string;
      rpID?: string;
      uv?: boolean;
      counter?: number;
      userHandle?: string;
    } = {},
  ): AuthenticationResponseJSON {
    const client = Buffer.from(
      JSON.stringify({
        type: 'webauthn.get',
        challenge: options.challenge,
        origin: changes.origin ?? 'https://ocmgr.test',
        crossOrigin: false,
      }),
    );
    const count = Buffer.alloc(4);
    count.writeUInt32BE(changes.counter ?? ++this.counter);
    const data = Buffer.concat([
      hash(changes.rpID ?? 'ocmgr.test'),
      Buffer.from([changes.uv === false ? 1 : 5]),
      count,
    ]);
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: client.toString('base64url'),
        authenticatorData: data.toString('base64url'),
        userHandle: changes.userHandle ?? this.userHandle,
        signature: sign(
          'sha256',
          Buffer.concat([data, hash(client)]),
          this.keys.privateKey,
        ).toString('base64url'),
      },
    };
  }
}
