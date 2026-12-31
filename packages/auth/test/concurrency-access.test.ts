/**
 * People joining, leaving, changing role, issuing keys and connecting agents at
 * the same time, in orders a seed decides (packages/db/test/interleave.ts),
 * with a request stopped partway in some of them.
 *
 * `access-orderings.test.ts` holds the orders that the Access model calls
 * faulty; this looks for the ones that nobody thought of. The requests, the
 * auth code and Postgres are real. A longer search:
 *
 *   CONCURRENCY_SEEDS=1000-1400 pnpm exec vitest run --root packages/auth \
 *     test/concurrency-access.test.ts
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import {
  type ApiScope,
  createApiKey,
  endWorkspaceMembership,
  revokeApiKey,
  schema,
  type Tx,
} from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Interleaver, seededRandom } from '../../db/test/interleave.js';
import { commitEnterpriseGrant } from '../src/enterprise-grants.js';
import { mcpResource } from '../src/mcp.js';
import { scimAccess } from '../src/scim.js';
import { memberRole } from '../src/session.js';
import { workspaceAccess } from '../src/workspace-access.js';
import { type AuthHarness, authHarness, databaseUrl, jar, PUBLIC_URL } from './harness.js';
import { emailSignIn } from './two-factor-helpers.js';

const ROLES = ['owner', 'member', 'viewer'] as const;
type Role = (typeof ROLES)[number];
const SCOPES: ApiScope[] = ['read', 'write', 'admin'];
/** What each role may do, written down here on purpose and not taken from the code. */
const ALLOWS: Record<Role, ApiScope[]> = {
  owner: ['read', 'write', 'admin'],
  member: ['read', 'write'],
  viewer: ['read'],
};

const KINDS = {
  role: 5,
  remove: 4,
  leave: 2,
  invite: 3,
  accept: 4,
  cancel: 2,
  key: 4,
  revoke: 1,
  allow: 4,
  disconnect: 2,
  gateway: 3,
  terminal: 2,
  directory: 3,
  enter: 2,
} as const;
type Kind = keyof typeof KINDS;

interface Person {
  name: string;
  email: string;
  userId: string;
  cookies: string[];
}
interface Entry {
  /** A bigserial, which arrives as text. */
  n: string;
  tx: string;
  what: string;
  was: Record<string, unknown> | null;
  now: Record<string, unknown> | null;
}
interface Op {
  name: string;
  run: () => Promise<string>;
}

/** Every change to access, in the order the workspace's lock put them in. */
const WATCH = `
  create table access_log
    (n bigserial, tx bigint default txid_current(), what text, was jsonb, now jsonb);
  create function note_access() returns trigger language plpgsql security definer as $$
  begin
    insert into public.access_log (what, was, now)
    values (tg_table_name, case when tg_op <> 'INSERT' then to_jsonb(old) end,
      case when tg_op <> 'DELETE' then to_jsonb(new) end);
    return null;
  end $$;
  create trigger note_access after insert or update or delete on auth_member
    for each row execute function note_access();
  create trigger note_access after insert or update on auth_invitation
    for each row execute function note_access();
  create trigger note_access after update on auth_scim_user
    for each row execute function note_access();
  create trigger note_access after insert on auth_oauth_consent
    for each row execute function note_access();
  create trigger note_access after insert on audit_events
    for each row execute function note_access();`;

class AccessWorld {
  readonly log: string[] = [];
  readonly problems: string[] = [];
  readonly people: Person[] = [];
  private readonly clients: string[] = [];
  private gatewayClient = '';
  private issuerId = '';
  /** Whom the last operation depends on: the next one often ends their access. */
  private aim: Person | undefined;
  private directory = { token: '', id: '' };
  /** Changes before this one are the start of the story, not part of it. */
  private begin = 0;
  /** What the terminal's test operation did: the command itself writes the history. */
  private readonly terminal = new Set<string>();

  private constructor(
    private readonly h: AuthHarness,
    private readonly random: () => number,
    readonly workspaceId: string,
    readonly elsewhere: string,
    private readonly domain: string,
  ) {}

  static async create(h: AuthHarness, random: () => number, tag: string) {
    const suffix = `${tag}-${randomUUID().slice(0, 8)}`;
    const world = new AccessWorld(
      h,
      random,
      await h.workspace(`Here ${suffix}`),
      await h.workspace(`Elsewhere ${suffix}`),
      `${suffix}.test`,
    );
    const start: [string, Role | null][] = [
      ['ada', 'owner'],
      ['bo', random() < 0.7 ? 'owner' : 'member'],
      ['cy', 'member'],
      ['di', random() < 0.5 ? 'viewer' : null],
      ['ed', null],
    ];
    for (const [name, role] of start) {
      const email = `${name}@${world.domain}`;
      const person = { name, email, userId: '', cookies: [] as string[] };
      world.people.push(person);
      person.cookies = jar([], (await emailSignIn(h, email)).cookies);
      const { rows } = await h.t.superuser.query<{ id: string }>(
        'select id from auth_user where email = $1',
        [email],
      );
      person.userId = rows[0]?.id ?? '';
      if (role) await h.joinWorkspace(email, world.workspaceId, role);
      // Everybody works in a second workspace too, which nothing here may touch.
      await h.joinWorkspace(email, world.elsewhere, 'owner');
    }
    const ada = world.people[0] as Person;
    for (const id of [randomUUID(), randomUUID()]) {
      await h.auth.db.insert(schema.oauthClient).values({ id: randomUUID(), clientId: id });
      world.clients.push(id);
    }
    world.gatewayClient = randomUUID();
    world.issuerId = randomUUID();
    await h.auth.db.insert(schema.oauthClient).values({
      id: randomUUID(),
      clientId: world.gatewayClient,
      clientDiscoveryId: 'cimd',
    });
    await h.auth.db.insert(schema.authTrustedIssuer).values({
      id: world.issuerId,
      organizationId: world.workspaceId,
      issuer: `https://${world.issuerId}.example.com`,
      jwksUri: `https://${world.issuerId}.example.com/keys`,
      acceptedAudiences: ['datum'],
      allowedGrants: ['jwt_bearer'],
      enabled: true,
    });
    await h.auth.db.insert(schema.authSsoDomain).values({
      id: randomUUID(),
      organizationId: world.workspaceId,
      domain: world.domain,
      domainVerified: true,
      domainVerificationToken: 'test',
    });
    await h.auth.db.insert(schema.authSsoProvider).values({
      id: randomUUID(),
      providerId: suffix,
      organizationId: world.workspaceId,
      userId: ada.userId,
      domain: world.domain,
      domainVerified: true,
      issuer: 'https://idp.example.test',
      enabled: true,
    });
    const { token } = await scimAccess(h.auth, {
      workspaceId: world.workspaceId,
      userId: ada.userId,
    }).create();
    // The company's directory manages one of them.
    const managed = world.people[2] as Person;
    world.directory = { token, id: '' };
    const made = await world.scim('/Users', 'POST', {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
      userName: managed.email,
      displayName: managed.name,
      emails: [{ value: managed.email, primary: true }],
      active: true,
    });
    if (made.status !== 201) throw new Error(`The directory refused: ${JSON.stringify(made)}`);
    world.directory.id = (made.body as { id: string }).id;
    // An agent connected elsewhere, a key issued elsewhere: nothing here ends them.
    for (const person of world.people) {
      await world.key(world.elsewhere, person, 'admin');
      await world.consent(person, world.clients[0] as string, [world.at(world.elsewhere)]);
    }
    // Whom the directory manages can also have gone, and be invited again.
    if (random() < 0.25)
      await h.t.superuser.query(
        'delete from auth_member where organization_id = $1 and user_id = $2',
        [world.workspaceId, managed.userId],
      );
    // Some were invited, and joined another way before they used the invitation.
    for (const [name, role] of start)
      if (role && name !== 'ada' && random() < 0.25)
        await h.t.superuser.query(
          `insert into auth_invitation (id, organization_id, email, role, status, expires_at, inviter_id)
           values ($1, $2, $3, $4, 'pending', now() + interval '2 days', $5)`,
          [
            randomUUID(),
            world.workspaceId,
            `${name}@${world.domain}`,
            world.pick(ROLES),
            ada.userId,
          ],
        );
    const [last] = await world.rows<{ n: number }>('select max(n)::int as n from access_log');
    world.begin = last?.n ?? 0;
    return world;
  }

  private at(workspaceId: string) {
    return mcpResource(PUBLIC_URL, workspaceId);
  }
  private pick<T>(from: readonly T[]): T {
    return from[Math.floor(this.random() * from.length)] as T;
  }
  private async scim(path: string, method: string, body: unknown) {
    const response = await this.h.auth.handler(
      new Request(`${PUBLIC_URL}/auth/scim/v2${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.directory.token}`,
          'content-type': 'application/scim+json',
        },
        body: JSON.stringify(body),
      }),
    );
    return { status: response.status, body: await response.json().catch(() => null) };
  }
  private key(workspaceId: string, person: Person, scope: ApiScope) {
    return this.h.t.db.tenant(workspaceId, (tx) =>
      createApiKey(tx, {
        name: `${person.name} ${scope}`,
        scopes: [scope],
        createdBy: { type: 'user', id: person.userId },
        createdByUserId: person.userId,
      }),
    );
  }
  /** What Allow writes: a new grant, or the one this client already has. */
  private async consent(person: Person, clientId: string, resources: string[]) {
    const { adapter } = await this.h.auth.scimContext();
    const same = await adapter.findMany<{ id: string; resources: string[] }>({
      model: 'oauthConsent',
      where: [
        { field: 'clientId', value: clientId },
        { field: 'userId', value: person.userId },
      ],
    });
    const stored = same.find((row) => String(row.resources) === String(resources));
    if (stored)
      await adapter.update({
        model: 'oauthConsent',
        where: [{ field: 'id', value: stored.id }],
        update: { resources, scopes: ['read'], updatedAt: new Date() },
      });
    else
      await adapter.create({
        model: 'oauthConsent',
        data: {
          clientId,
          userId: person.userId,
          scopes: ['read'],
          resources,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      });
  }

  private async rows<T extends object>(text: string, values: unknown[] = []): Promise<T[]> {
    return (await this.h.t.superuser.query<T>(text, values)).rows;
  }
  private members(workspaceId = this.workspaceId) {
    return this.rows<{ id: string; user_id: string; role: Role }>(
      'select id, user_id, role from auth_member where organization_id = $1',
      [workspaceId],
    );
  }

  /** Everybody has a session again, as after opening the app. */
  private async signIn() {
    const inside = new Set((await this.members()).map((m) => m.user_id));
    for (const person of this.people) {
      const session = await this.h.call('/auth/get-session', { cookies: person.cookies });
      if (!(session.body as { user?: unknown } | null)?.user)
        person.cookies = jar([], (await emailSignIn(this.h, person.email)).cookies);
      if (inside.has(person.userId)) await this.enter(person, this.workspaceId);
    }
  }
  private enter(person: Person, organizationId: string) {
    return this.h.call('/auth/organization/set-active', {
      cookies: person.cookies,
      body: { organizationId },
    });
  }

  async ops(count: number, first: Kind): Promise<Op[]> {
    await this.signIn();
    const bag = Object.entries(KINDS).flatMap(([kind, weight]) =>
      Array.from({ length: weight }, () => kind as Kind),
    );
    const made: Op[] = [await this.op(first)];
    while (made.length < count)
      made.push(
        await this.op(
          this.aim && this.random() < 0.4 ? this.pick(['role', 'remove'] as const) : this.pick(bag),
        ),
      );
    this.aim = undefined;
    return made;
  }

  private async op(kind: Kind): Promise<Op> {
    const { h, workspaceId } = this;
    const members = await this.members();
    const inside = this.people.filter((p) => members.some((m) => m.user_id === p.userId));
    const owners = inside.filter((p) =>
      members.some((m) => m.user_id === p.userId && m.role === 'owner'),
    );
    const invited = await this.rows<{ id: string; email: string; role: Role }>(
      `select id, email, role from auth_invitation
       where organization_id = $1 and status = 'pending' order by email, role`,
      [workspaceId],
    );
    // Mostly somebody who may, now and then somebody who may not.
    const by = this.random() < 0.9 ? this.pick(owners) : this.pick(this.people);
    const aimed = this.aim && inside.includes(this.aim) && this.random() < 0.7;
    const who = aimed ? (this.aim as Person) : this.pick(inside);
    this.aim = ['key', 'allow', 'gateway'].includes(kind) ? who : by;
    const anyone = this.pick(this.people);
    const memberId = members.find((m) => m.user_id === who.userId)?.id ?? '';
    const post = async (path: string, person: Person, body: unknown) =>
      String(
        (await h.call(`/auth/organization/${path}`, { cookies: person.cookies, body })).status,
      );
    switch (kind) {
      case 'role': {
        const role = this.pick(ROLES);
        return {
          name: `role ${by.name} makes ${who.name} ${role}`,
          run: () =>
            post('update-member-role', by, { organizationId: workspaceId, memberId, role }),
        };
      }
      case 'remove':
        return {
          name: `remove ${by.name} removes ${who.name}`,
          run: () =>
            post('remove-member', by, { organizationId: workspaceId, memberIdOrEmail: memberId }),
        };
      case 'leave':
        return {
          name: `leave ${who.name}`,
          run: () => post('leave', who, { organizationId: workspaceId }),
        };
      case 'invite': {
        const outside = this.people.filter((p) => !inside.includes(p));
        const guest = outside.length ? this.pick(outside) : anyone;
        const role = this.pick(ROLES);
        return {
          name: `invite ${by.name} invites ${guest.name} as ${role}`,
          run: () =>
            post('invite-member', by, { organizationId: workspaceId, email: guest.email, role }),
        };
      }
      case 'accept': {
        let invitation = invited.length ? this.pick(invited) : undefined;
        if (!invitation) {
          const outside = this.people.filter((p) => !inside.includes(p));
          const guest = outside.length ? this.pick(outside) : undefined;
          const from = this.pick(owners);
          if (!guest) return this.op('role');
          const role = this.pick(ROLES);
          const id = randomUUID();
          await this.h.t.superuser.query(
            `insert into auth_invitation (id, organization_id, email, role, status, expires_at, inviter_id)
             values ($1, $2, $3, $4, 'pending', now() + interval '2 days', $5)`,
            [id, workspaceId, guest.email, role, from.userId],
          );
          invitation = { id, email: guest.email, role };
          this.log.push(`   (${from.name} had invited ${guest.name} as ${role})`);
        }
        const { id, email, role } = invitation;
        const [sent] = await this.rows<{ inviter_id: string }>(
          'select inviter_id from auth_invitation where id = $1',
          [id],
        );
        this.aim = this.people.find((p) => p.userId === sent?.inviter_id);
        const guest = this.people.find((p) => p.email === email) as Person;
        return {
          name: `accept ${guest.name} as ${role}`,
          run: () => post('accept-invitation', guest, { invitationId: id }),
        };
      }
      case 'cancel': {
        if (!invited.length) return this.op('invite');
        const invitation = this.pick(invited);
        return {
          name: `cancel ${by.name} cancels ${invitation.email.split('@')[0]}'s invitation`,
          run: () => post('cancel-invitation', by, { invitationId: invitation.id }),
        };
      }
      case 'key': {
        const scope = this.pick(SCOPES);
        return {
          name: `key ${who.name} ${scope}`,
          run: async () => {
            await this.key(workspaceId, who, scope);
            return 'made';
          },
        };
      }
      case 'revoke': {
        const keys = await this.rows<{ id: string; name: string }>(
          'select id, name from api_keys where workspace_id = $1 and revoked_at is null order by name',
          [workspaceId],
        );
        if (!keys.length) return this.op('key');
        const key = this.pick(keys);
        return {
          name: `revoke ${key.name}`,
          run: async () => {
            const actor = { type: 'user' as const, id: by.userId };
            await h.t.db.tenant(workspaceId, (tx) => revokeApiKey(tx, key.id, new Date(), actor));
            return 'done';
          },
        };
      }
      case 'allow': {
        const client = this.random() < 0.7 ? 0 : 1;
        const here = this.at(workspaceId);
        const resources = this.pick([
          [here],
          [here],
          [`${here}/gateway/crm`],
          [here, this.at(this.elsewhere)],
        ]);
        return {
          name: `allow ${who.name} client ${client} at ${resources.length === 2 ? 'both' : resources[0]?.split('/mcp/')[1]?.slice(36) || 'here'}`,
          run: async () => {
            await this.consent(who, this.clients[client] as string, resources);
            return 'saved';
          },
        };
      }
      case 'disconnect': {
        const back = this.random() < 0.4;
        const viewer = this.random() < 0.5 ? who : by;
        const access = () =>
          workspaceAccess(
            h.auth,
            {
              workspaceId,
              viewerId: viewer.userId,
              sessionUserId: viewer.userId,
              admin: owners.includes(viewer),
            },
            h.t.db,
          );
        if (back) {
          const [grant] = await this.rows<{ id: string }>(
            `select id from auth_enterprise_grant where organization_id = $1 and user_id = $2`,
            [workspaceId, who.userId],
          );
          if (!grant) return this.op('gateway');
          return {
            name: `disconnect undone by ${who.name}`,
            run: async () => {
              await workspaceAccess(
                h.auth,
                { workspaceId, viewerId: who.userId, sessionUserId: who.userId, admin: false },
                h.t.db,
              ).reconnect(this.gatewayClient, grant.id);
              return 'done';
            },
          };
        }
        const client = this.random() < 0.5 ? this.gatewayClient : (this.clients[0] as string);
        return {
          name: `disconnect ${viewer.name} disconnects ${who.name}'s ${client === this.gatewayClient ? 'gateway' : 'client 0'}`,
          run: async () => {
            await access().disconnect(client, who.userId);
            return 'done';
          },
        };
      }
      case 'gateway':
        return {
          name: `gateway ${who.name}`,
          run: async () => {
            const role = await memberRole(h.auth, who.userId, workspaceId);
            if (!role) return 'refused';
            const issuer = `https://${this.issuerId}.example.com`;
            await commitEnterpriseGrant(
              h.auth.db,
              this.gatewayClient,
              {
                workspaceId,
                userId: who.userId,
                issuerId: this.issuerId,
                role,
                scopes: ['read'],
                subject: who.userId,
                claims: { iss: issuer, sub: who.userId },
              },
              [
                {
                  grant: 'jwt_bearer',
                  audiences: ['datum'],
                  issuerId: this.issuerId,
                  jti: randomUUID(),
                  expiresAt: new Date(Date.now() + 300_000),
                },
              ],
              async (grant) => grant,
            );
            return 'saved';
          },
        };
      case 'terminal': {
        // The last owner check is the command's own; packages/cli tests it.
        const other = this.pick(inside.filter((p) => !owners.includes(p)));
        if (!other) return this.op('role');
        const id = members.find((m) => m.user_id === other.userId)?.id ?? '';
        return {
          name: `terminal removes ${other.name}`,
          run: async () => {
            await h.auth.db.transaction(async (tx) => {
              await tx
                .select({ id: schema.authOrganization.id })
                .from(schema.authOrganization)
                .where(eq(schema.authOrganization.id, workspaceId))
                .for('update');
              const [now] = await tx
                .select({ role: schema.authMember.role })
                .from(schema.authMember)
                .where(eq(schema.authMember.id, id));
              if (!now || now.role === 'owner') return;
              const { rows } = await tx.execute<{ id: string }>(
                sql`select txid_current()::text as id`,
              );
              this.terminal.add(rows[0]?.id ?? '');
              await endWorkspaceMembership(tx as unknown as Tx, {
                memberId: id,
                workspaceId,
                userId: other.userId,
                actor: { type: 'operator', id: 'terminal' },
              });
            });
            return 'done';
          },
        };
      }
      case 'directory': {
        const active = this.random() < 0.45;
        return {
          name: `directory turns ${this.people[2]?.name} ${active ? 'on' : 'off'}`,
          run: async () =>
            String(
              (
                await this.scim(`/Users/${this.directory.id}`, 'PATCH', {
                  schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
                  Operations: [{ op: 'replace', path: 'active', value: active }],
                })
              ).status,
            ),
        };
      }
      case 'enter':
        return {
          name: `enter ${who.name}`,
          run: async () => String((await this.enter(who, workspaceId)).status),
        };
    }
  }

  note(ops: Op[], results: PromiseSettledResult<string>[], crashed: boolean[]) {
    ops.forEach((op, n) => {
      const result = results[n];

      this.log.push(
        `${op.name}: ${
          crashed[n]
            ? 'stopped'
            : result?.status === 'fulfilled'
              ? result.value
              : `refused ${String(result?.reason).slice(0, 120)}`
        }`,
      );
      // Except: Better Auth answers 500 when the session that switches workspace
      // ended with the membership a moment before. Nothing is saved.
      const ours = !crashed[n] && !op.name.startsWith('enter ');
      if (ours && result?.status === 'fulfilled' && /^5/.test(result.value))
        this.problems.push(`AC-7 ${op.name} answered ${result.value}`);
      // A refusal is one of ours; an error of the database's own is not.
      const cause = result?.status === 'rejected' && (result.reason.cause ?? result.reason);
      if (!crashed[n] && cause && /^[0-9A-Z]{5}$/.test(cause.code ?? ''))
        this.problems.push(`AC-7 ${op.name}: ${cause.code} ${cause.message}`);
    });
  }

  async check() {
    const bad = (rule: string) => this.problems.push(rule);
    const { workspaceId } = this;
    const name = (id: unknown) => this.people.find((p) => p.userId === id)?.name ?? String(id);
    const members = await this.members();
    const roles = new Map(members.map((m) => [m.user_id, m.role]));
    if (!members.some((m) => m.role === 'owner')) bad('AC-1 nobody owns the workspace');

    const keys = await this.rows<{ name: string; scopes: ApiScope[]; by: string }>(
      `select name, scopes, created_by_user_id as by from api_keys
       where workspace_id = $1 and revoked_at is null and created_by_user_id is not null`,
      [workspaceId],
    );
    for (const key of keys) {
      const role = roles.get(key.by);
      if (!role) bad(`AC-2 the key "${key.name}" works and its issuer is gone`);
      else if (key.scopes.some((scope) => !ALLOWS[role].includes(scope)))
        bad(`AC-2 the key "${key.name}" works and its issuer is only a ${role}`);
    }

    const agents = await this.rows<{ what: string; user_id: string }>(
      `select 'agent' as what, user_id from auth_oauth_consent where resources::text like $2
       union all select 'agent through the gateway', user_id from auth_enterprise_grant
        where organization_id = $1::uuid and revoked_at is null
       union all select 'open session', user_id from auth_session
        where active_organization_id = $1::uuid`,
      [workspaceId, `%/mcp/${workspaceId}%`],
    );
    for (const agent of agents)
      if (!roles.has(agent.user_id))
        bad(`AC-3 ${name(agent.user_id)} is gone and still has an ${agent.what}`);

    // What everybody has in their other workspace is still there.
    const [other] = await this.rows<{ members: number; keys: number; agents: number }>(
      `select (select count(*)::int from auth_member where organization_id = $1::uuid) as members,
        (select count(*)::int from api_keys where workspace_id = $1::uuid and revoked_at is null) as keys,
        (select count(distinct user_id)::int from auth_oauth_consent where resources::text like $2) as agents`,
      [this.elsewhere, `%/mcp/${this.elsewhere}%`],
    );
    // Somebody may disconnect "client 0" here only: elsewhere it stays connected.
    if (JSON.stringify(other) !== '{"members":5,"keys":5,"agents":5}')
      bad(`AC-4 the other workspace changed: ${JSON.stringify(other)}`);

    await this.replay(bad, name, roles);
  }

  /** Read the changes back in order: each was allowed when it was made, and is on record. */
  private async replay(
    bad: (rule: string) => void,
    name: (id: unknown) => string,
    final: Map<string, Role>,
  ) {
    const entries = await this.rows<Entry>(
      `select * from access_log
       where coalesce(now, was)->>'organization_id' = $1 or now->>'workspace_id' = $1
         or now->>'provisioning_domain_id' = $1
         or (what = 'auth_oauth_consent' and now->>'resources' like $2) order by n`,
      [this.workspaceId, `%/mcp/${this.workspaceId}%`],
    );
    const roles = new Map<unknown, unknown>();
    /** Per person: the changes made, minus the changes on record. */
    const owed = new Map<string, number>();
    const owe = (key: string, by: number) => owed.set(key, (owed.get(key) ?? 0) + by);
    /** The roles as each transaction found them. */
    const found = new Map<string, Map<unknown, unknown>>();
    /** Per guest: everybody whose invitation they accepted. */
    const accepted = new Map<unknown, unknown[]>();
    /** When each invitation was sent, and when each person last went out. */
    const invited = new Map<unknown, { email: unknown; at: number; open: boolean }>();
    const left = new Map<unknown, number>();
    /** Per guest: the invitation they accepted last. */
    const used = new Map<unknown, unknown>();
    for (const entry of entries) {
      const before = found.get(entry.tx) ?? new Map(roles);
      found.set(entry.tx, before);
      const row = entry.now ?? entry.was ?? {};
      if (entry.what === 'auth_member') {
        const [was, now] = [entry.was?.role, entry.now?.role];
        if (entry.now) roles.set(row.user_id, now);
        else {
          roles.delete(row.user_id);
          left.set(this.people.find((p) => p.userId === row.user_id)?.email, Number(entry.n));
        }
        if (was !== now && !this.terminal.has(entry.tx) && Number(entry.n) > this.begin)
          owe(`${name(row.user_id)} from ${was ?? 'outside'} to ${now ?? 'outside'}`, 1);
      } else if (entry.what === 'auth_scim_user') {
        // Turned off in the directory: also out, if they had not joined yet.
        if (entry.was?.active && !row.active) left.set(row.primary_email, Number(entry.n));
      } else if (entry.what === 'auth_invitation') {
        const at = invited.get(row.id)?.at ?? Number(entry.n);
        invited.set(row.id, { email: row.email, at, open: row.status === 'pending' });
        if (row.status === 'accepted') used.set(row.email, row.id);
        if (row.status === 'accepted')
          accepted.set(row.email, [...(accepted.get(row.email) ?? []), row.inviter_id]);
      } else if (entry.what === 'auth_oauth_consent') {
        if (!before.has(row.user_id))
          bad(`AC-5 ${name(row.user_id)} allowed an agent from outside`);
      } else {
        const action = String(row.action);
        const actor = before.get(row.actor_id);
        const subject = (row.subjects as { userId?: string })?.userId;
        const after = row.after as {
          role?: string;
          source?: string;
          scopes?: ApiScope[];
          reason?: string;
        } | null;
        const was = row.before as { role?: string } | null;
        const step = `${name(subject)} from ${was?.role ?? 'outside'} to ${after?.role ?? 'outside'}`;
        if (
          /^workspace_user\.(added|removed|role_changed)$/.test(action) &&
          Number(entry.n) > this.begin
        )
          owe(step, -1);
        // Whoever acts in the app has to be allowed to at that moment.
        if (row.actor_type !== 'user') continue;
        if (action === 'workspace_user.added') {
          const email = this.people.find((p) => p.userId === subject)?.email;
          const inviters = accepted.get(email) ?? [];
          const sent = invited.get(used.get(email))?.at ?? 0;
          if (after?.source === 'invitation' && sent < (left.get(email) ?? 0))
            bad(`AC-8 ${step} on an invitation from before they went out`);
          if (after?.source === 'invitation' && !inviters.some((id) => before.get(id) === 'owner'))
            bad(`AC-5 ${step} on the invitation of somebody who is no owner`);
        } else if (after?.reason === 'invitee_left_workspace') {
          // Whoever goes takes their open invitations with them, also by leaving.
        } else if (action.startsWith('workspace_user.')) {
          if (actor !== 'owner' && !(subject === row.actor_id && action.endsWith('.removed')))
            bad(`AC-5 ${name(row.actor_id)} (${actor ?? 'outside'}) did ${action} ${step}`);
        } else if (action === 'api_key.created') {
          if (actor !== 'owner')
            bad(`AC-5 ${name(row.actor_id)} (${actor ?? 'outside'}) made a key: ${after?.scopes}`);
        }
      }
    }
    for (const { email, at, open } of invited.values())
      if (open && at < (left.get(email) ?? 0)) bad(`AC-8 ${email} went out and is still invited`);
    if (JSON.stringify([...roles].sort()) !== JSON.stringify([...final].sort()))
      bad('AC-6 the log of changes is not the membership: the test is wrong');
    for (const [step, n] of owed) {
      if (n < 0) bad(`AC-6 on record and never happened: ${step}`);
      // The directory writes who it turned on or off in its own log, not in this history.
      const directory = step.startsWith(`${this.people[2]?.name} `) && step.includes('outside');
      if (n > 0 && !directory) bad(`AC-6 happened and is not on record: ${step}`);
    }
  }
}

const range = process.env.CONCURRENCY_SEEDS?.split('-').map(Number);
const kinds = Object.keys(KINDS) as Kind[];
const SEEDS = Array.from(
  { length: range ? (range[1] ?? (range[0] as number)) - (range[0] as number) + 1 : 100 },
  (_, n) => (range?.[0] ?? 1) + n,
);
const LIMIT_MS = Number(process.env.CONCURRENCY_SECONDS ?? 120) * 1000;

describe.skipIf(!databaseUrl())('access in every order', () => {
  let h: AuthHarness;
  let i: Interleaver;
  beforeAll(async () => {
    h = await authHarness();
    i = new Interleaver(h.t.url, h.t.superuser, 2);
    i.gate(h.pool);
    i.gate(h.t.pool);
    await h.t.superuser.query(WATCH);
  });
  afterAll(async () => {
    await i?.close();
    await h?.close();
  });

  it('keeps every rule', async () => {
    const started = Date.now();
    const failures: unknown[] = [];
    const ended = new Map<string, number>();
    let ran = 0;
    for (const seed of SEEDS) {
      if (Date.now() - started > LIMIT_MS) break;
      ran += 1;
      const random = seededRandom(seed);
      const world = await AccessWorld.create(h, random, `s${seed}`);
      const bursts = 2 + Math.floor(random() * 3);
      for (let burst = 0; burst < bursts; burst++) {
        const ops = await world.ops(
          2 + Math.floor(random() * 3),
          kinds[(seed + burst * 5) % kinds.length] as Kind,
        );
        world.log.push(`-- together: ${ops.map((op) => op.name).join(' | ')}`);
        const { results, crashed, trace } = await i.run(
          ops.map((op) => op.run),
          {
            seed: seed * 31 + burst,
            ...(random() < 0.25
              ? {
                  crash: {
                    op: Math.floor(random() * ops.length),
                    statement: Math.floor(random() * 40),
                    when: random() < 0.5 ? 'before' : 'after',
                  },
                }
              : {}),
          },
        );
        if (process.env.CONCURRENCY_TRACE) world.log.push(...trace.map((line) => `     ${line}`));
        world.note(ops, results, crashed);
        await world.check();
        if (world.problems.length) break;
      }
      for (const line of world.log) {
        const [, kind, how] = /^(\w+) .*: (\w+)/.exec(line) ?? [];
        if (kind && kind in KINDS)
          ended.set(`${kind}: ${how}`, (ended.get(`${kind}: ${how}`) ?? 0) + 1);
      }
      if (world.problems.length) {
        const failure = { seed, problems: world.problems.slice(0, 6), log: world.log };
        failures.push(failure);
        if (process.env.CONCURRENCY_OUT)
          appendFileSync(process.env.CONCURRENCY_OUT, `${JSON.stringify(failure)}\n`);
      }
    }
    process.stdout.write(
      `${ran} seeds, ${failures.length} with a fault, ${Math.round((Date.now() - started) / 1000)} s; ${[
        ...ended,
      ]
        .sort()
        .map(([k, n]) => `${k} ${n}`)
        .join(', ')}\n`,
    );
    expect(failures).toEqual([]);
  }, 900_000);
});
