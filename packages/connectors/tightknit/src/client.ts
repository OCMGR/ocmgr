import { ApiClient, type ClientOptions } from '@ocmgr/connector-http';
import { z } from 'zod';

export type { ClientOptions };
export const TIGHTKNIT_API_URL = 'https://api.tightknit.ai/admin/v0';
const Response = z.object({ success: z.literal(true), data: z.unknown() });
export class TightknitClient {
  private readonly client: ApiClient;
  constructor(key: string, options: ClientOptions = {}) {
    this.client = new ApiClient(
      TIGHTKNIT_API_URL,
      { Authorization: `Bearer ${key}` },
      { ...options, kind: 'tightknit' },
      350,
    );
  }
  async get(path: string, params: Record<string, string | number> = {}, signal?: AbortSignal) {
    const raw = await this.client.request<unknown>(path, params, signal);
    const response = Response.safeParse(raw);
    if (!response.success)
      throw new Error('Tightknit returned an invalid response; check permissions and API version.');
    return response.data.data;
  }
}
