import { readJsonBounded } from '@ocmgr/egress';
import { z } from 'zod';
import { MigrationSourceError } from '../errors.js';
import { normalizeMigrationRecord } from './normalize.js';
import type { MigrationDataset, MigrationPage, MigrationSource } from './types.js';

export const COMMONROOM_API = 'https://api.commonroom.io/api/v2/';
const paths: Record<MigrationDataset, string | null> = {
  contacts: 'contacts',
  organizations: 'organizations',
  activities: 'activities',
  tags: 'tags',
  segments: 'segments',
  customFields: 'custom-fields',
  providers: 'providers',
  memberships: null,
};
export const COMMONROOM_COLUMNS: Partial<Record<MigrationDataset, string>> = {
  contacts:
    'fullName,avatarUrl,location,primaryEmail,title,companyName,companyWebsite,profiles,jobHistory,segments,tags,url,cf_*,recordCount',
  organizations: 'location,profiles,employees,contactsCount,tags,cf_*,recordCount',
  activities: 'contactId,providerId,providerName,subSourceNames,url,recordCount',
};
const envelope = z.object({
  success: z.boolean(),
  data: z.array(z.record(z.string(), z.unknown())),
  meta: z
    .object({
      nextCursor: z.string().nullable().optional(),
      recordCount: z.number().int().nonnegative().optional(),
    })
    .optional(),
});
export function commonRoomRestSource(options: {
  token: string;
  fetch?: typeof fetch;
  now?: () => Date;
}): MigrationSource {
  const request = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());
  async function get(path: string, params = new URLSearchParams()): Promise<unknown> {
    let response: Response;
    const signal = AbortSignal.timeout(30000);
    try {
      response = await request(new URL(path + (params.size ? `?${params}` : ''), COMMONROOM_API), {
        headers: { authorization: `Bearer ${options.token}`, accept: 'application/json' },
        redirect: 'error',
        signal,
      });
    } catch {
      throw new MigrationSourceError('network');
    }
    if (!response.ok) void response.body?.cancel().catch(() => {});
    if (response.status === 401) throw new MigrationSourceError('auth');
    if (response.status === 403) throw new MigrationSourceError('permission');
    if (response.status === 429) {
      const value = response.headers.get('retry-after') ?? '60';
      const seconds = /^\d+$/.test(value)
        ? Number(value)
        : Math.ceil((Date.parse(value) - now().getTime()) / 1000);
      throw new MigrationSourceError(
        'rate_limit',
        Number.isFinite(seconds) ? Math.max(1, Math.min(86400, seconds)) : 60,
      );
    }
    if (response.status >= 500) throw new MigrationSourceError('network');
    if (!response.ok) throw new MigrationSourceError('contract');
    try {
      return await readJsonBounded(response, {
        maxBytes: 16 * 1024 * 1024,
        timeoutMs: 30000,
        signal,
      });
    } catch {
      throw new MigrationSourceError('contract');
    }
  }
  return {
    transport: 'rest',
    async workspace() {
      const result = z
        .object({ communityId: z.string().min(1) })
        .safeParse(await get('api-token-status'));
      if (!result.success) throw new MigrationSourceError('contract');
      return result.data.communityId;
    },
    async capabilities() {
      return Object.fromEntries(
        Object.entries(paths)
          .filter(([, path]) => path)
          .map(([dataset]) => [
            dataset,
            COMMONROOM_COLUMNS[dataset as MigrationDataset]?.split(',') ?? [],
          ]),
      );
    },
    async page(dataset, cursor, opts): Promise<MigrationPage> {
      const path = paths[dataset];
      if (!path) throw new MigrationSourceError('contract');
      const paginated = ['contacts', 'organizations', 'activities'].includes(dataset);
      const params = new URLSearchParams(paginated ? { limit: '500' } : {});
      if (cursor) params.set('cursor', cursor);
      const cols = COMMONROOM_COLUMNS[dataset];
      if (cols) params.set('cols', cols);
      if (dataset === 'contacts' || dataset === 'organizations') {
        params.set('sort', 'id');
        params.set('direction', 'asc');
      }
      if (opts?.oldest && dataset === 'activities') {
        params.set('sort', 'activityTime');
        params.set('direction', 'asc');
      }
      const parsed = envelope.safeParse(await get(path, params));
      if (!parsed.success || !parsed.data.success || parsed.data.data.length > 1000)
        throw new MigrationSourceError('contract');
      const nextCursor = parsed.data.meta?.nextCursor ?? null;
      if (nextCursor && nextCursor === cursor) throw new MigrationSourceError('contract');
      const records: MigrationPage['records'] = [];
      let rejected = 0;
      const extractedAt = now().toISOString();
      for (const raw of parsed.data.data) {
        // Network extraction must have real vendor IDs. Row positions change between requests.
        if (typeof raw.id !== 'string' && typeof raw.id !== 'number') {
          rejected++;
          continue;
        }
        try {
          records.push(
            normalizeMigrationRecord(raw, { dataset, dialect: 'api', extractedAt, fallbackId: '' }),
          );
        } catch {
          rejected++;
        }
      }
      return {
        records,
        nextCursor,
        total: parsed.data.meta?.recordCount ?? null,
        rejected,
        warnings: [],
      };
    },
  };
}
