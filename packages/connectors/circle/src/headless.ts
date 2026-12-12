import type { ConnectorContext } from '@ocmgr/core';
import { z } from 'zod';
import {
  type CircleClient,
  CircleHttpError,
  CircleOptionalScopeError,
  CircleScopeRefusal,
} from './client.js';
import type { CircleConfig } from './config.js';
import { optionalId, optionalRow, requireCommunity, row } from './parse.js';

type Ctx = ConnectorContext<CircleConfig>;
const refused = (message: string) => new CircleScopeRefusal(message, 'headless-access');
const Auth = z.object({
  access_token: z.string().min(1).max(16384),
  access_token_expires_at: z.iso.datetime({ offset: true }),
  community_member_id: z.number().int().positive().safe(),
  community_id: z.number().int().positive().safe(),
});

/** One page-scoped actor token; never persisted, returned in diagnostics or refreshed. */
export class CircleHeadless {
  private token: string | undefined;
  private expiresAt = 0;
  constructor(
    protected readonly ctx: Ctx,
    protected readonly api: CircleClient,
  ) {}

  async verifyActor(): Promise<{ memberId: string; userId: string }> {
    try {
      return await this.proveActor();
    } catch (error) {
      // Revoked Headless token or removed admin. An Admin 401 is the whole
      // connection's failure and a 5xx is a retry, so neither is reclassified.
      if (
        error instanceof CircleHttpError &&
        [401, 403, 404, 410].includes(error.status) &&
        !(error.status === 401 && error.service === 'Admin API')
      )
        throw new CircleOptionalScopeError(error, 'headless-access');
      throw error;
    }
  }

  private async proveActor(): Promise<{ memberId: string; userId: string }> {
    const memberId = this.ctx.config.headlessMemberId;
    if (!memberId) throw new Error('Choose one fixed Circle Headless admin member ID.');
    this.api.requireBudget(3);
    // Resolve the Admin identity before impersonation, without email matching.
    const admin = row(await this.api.get(`community_members/${memberId}`));
    requireCommunity(this.ctx, admin.community_id, 'headless-access');
    if (optionalId(admin.id) !== memberId) throw refused('Circle returned another admin member.');
    const userId = optionalId(admin.user_id);
    if (!userId) throw refused('The selected Circle Headless admin has no user account.');
    let auth: z.infer<typeof Auth>;
    try {
      auth = Auth.parse(await this.api.headlessAuth(memberId));
    } catch (error) {
      // Transport failures are already secret-free. Schema errors could contain
      // provider material, so do not include those in a stored verification log.
      if (error instanceof z.ZodError)
        throw new Error('Circle returned invalid Headless authentication metadata.');
      throw error;
    }
    requireCommunity(this.ctx, auth.community_id, 'headless-access');
    if (String(auth.community_member_id) !== memberId)
      throw refused('Circle Headless token belongs to another member.');
    if (Date.parse(auth.access_token_expires_at) <= Date.parse(this.ctx.now()) + 30000)
      throw new Error('Circle Headless token expires too soon; retry verification.');
    // A member token is never used for any other actor, even within the community.
    const current = row(await this.api.headlessGet('community_member', auth.access_token));
    if (
      optionalId(current.id) !== memberId ||
      optionalId(current.user_id) !== userId ||
      optionalRow(current.roles)?.admin !== true
    )
      throw refused('Circle Headless access requires the selected admin account.');
    this.token = auth.access_token;
    this.expiresAt = Date.parse(auth.access_token_expires_at);
    return { memberId, userId };
  }

  protected async access(): Promise<string> {
    if (!this.hasCurrentAccess()) await this.verifyActor();
    if (!this.token)
      throw new Error('Circle Headless verification did not return an access token.');
    return this.token;
  }

  protected hasCurrentAccess(): boolean {
    return this.token !== undefined && this.expiresAt > Date.parse(this.ctx.now()) + 30000;
  }
}
