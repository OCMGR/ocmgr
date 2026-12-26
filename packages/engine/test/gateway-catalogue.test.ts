import { describe, expect, it } from 'vitest';
import { actHash } from '../src/act-journal.js';
import {
  declaredIdempotencyKey,
  describeAction,
  protectedForwardArguments,
  validateProtectedCall,
} from '../src/gateway-catalogue.js';
import { checkPolicy, findReferences, parseGatewayPolicy } from '../src/gateway-resolve.js';

const schema = {
  type: 'object',
  properties: {
    email: { type: 'string', format: 'email' },
    note: { type: 'string', maxLength: 20 },
    idempotency_key: { type: 'string' },
  },
  required: ['email'],
};
const policyFor = (input: unknown, generation = 3) =>
  parseGatewayPolicy({
    version: 2,
    generation,
    tools: ['create'],
    rules: [{ tool: 'create', fingerprint: actHash(input), inputs: { '/email': ['email'] } }],
  });
const identity = (args: Record<string, unknown>) => args;

describe('protected gateway catalogue', () => {
  it('shows the shape of a reference when one is malformed', () => {
    expect(() => findReferences({ email: '{{datum:nobody.email}}' })).toThrow(
      /email.*datum:<member id>\.<field> in double braces/,
    );
  });

  it('describes a zero-argument tool that omits properties as a reviewable action', () => {
    const action = describeAction({ name: 'whoami', inputSchema: { type: 'object' } });
    expect(action).toMatchObject({ supported: true, inputs: [] });
    const policy = policyFor({ type: 'object' });
    expect(() =>
      validateProtectedCall(
        parseGatewayPolicy({
          ...policy,
          tools: ['whoami'],
          rules: [{ ...policy.rules?.[0], tool: 'whoami', inputs: {} }],
        }),
        3,
        'whoami',
        { type: 'object' },
        {},
      ),
    ).not.toThrow();
    // Still closed: arguments a zero-argument schema does not declare are refused.
    expect(() =>
      validateProtectedCall(
        parseGatewayPolicy({
          ...policy,
          tools: ['whoami'],
          rules: [{ ...policy.rules?.[0], tool: 'whoami', inputs: {} }],
        }),
        3,
        'whoami',
        { type: 'object' },
        { extra: 'x' },
      ),
    ).toThrow(/Schema unavailable/);
  });

  it('refuses a changed live schema, another generation and undeclared arguments', () => {
    const policy = policyFor(schema);
    const ok = { email: 'ada@example.com' };
    expect(() => validateProtectedCall(policy, 3, 'create', schema, ok)).not.toThrow();
    expect(() => validateProtectedCall(policy, 4, 'create', schema, ok)).toThrow();
    expect(() =>
      validateProtectedCall(
        policy,
        3,
        'create',
        { ...schema, properties: { ...schema.properties, bcc: { type: 'string' } } },
        ok,
      ),
    ).toThrow();
    expect(() =>
      validateProtectedCall(policy, 3, 'create', schema, { ...ok, bcc: 'x@example.com' }),
    ).toThrow();
  });

  it('gives an act call key to a declared, omitted idempotency property', () => {
    const policy = policyFor(schema);
    const args = { email: '{{datum:00000000-0000-4000-8000-000000000001.email}}' };
    const resolve = () => ({ email: 'ada@example.com' });
    const key = 'a'.repeat(64);
    expect(
      protectedForwardArguments(
        policy,
        3,
        'create',
        schema,
        args,
        (a) => ({ ...a, ...resolve() }),
        key,
      ),
    ).toEqual({ ...args, idempotency_key: key });
    // Direct (non-act) calls have no key; a caller-supplied value is kept.
    expect(
      protectedForwardArguments(policy, 3, 'create', schema, args, (a) => ({ ...a, ...resolve() })),
    ).toBe(args);
    expect(declaredIdempotencyKey(schema, { idempotency_key: 'mine' })).toBeUndefined();
  });

  it('forwards without the key when the reviewed schema would refuse it, never instead of validating', () => {
    const narrow = {
      ...schema,
      properties: { ...schema.properties, idempotency_key: { type: 'string', maxLength: 8 } },
    };
    const policy = policyFor(narrow);
    const args = { email: 'ada@example.com' };
    expect(
      protectedForwardArguments(policy, 3, 'create', narrow, args, identity, 'b'.repeat(64)),
    ).toBe(args);
    expect(() =>
      protectedForwardArguments(policy, 3, 'create', narrow, { email: 'nope' }, identity, 'k'),
    ).toThrow(/Schema unavailable/);
  });

  it('allows references only at reviewed input paths for an approved action', () => {
    const policy = policyFor(schema);
    const member = '00000000-0000-4000-8000-000000000001';
    const at = (args: unknown) => checkPolicy(policy, 'create', findReferences(args));
    expect(() => at({ email: `{{datum:${member}.email}}` })).not.toThrow();
    expect(() => at({ note: `{{datum:${member}.email}}` })).toThrow(/not approved/);
    expect(() => at({ email: `{{datum:${member}.first_name}}` })).toThrow(/not approved/);
    expect(() => checkPolicy(policy, 'delete', [])).toThrow(/not been approved/);
  });
});
