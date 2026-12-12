/**
 * `deploy/render.yaml` against Render's own published schema.
 *
 * Separate from `render-blueprint.test.ts` because this one fetches: the
 * schema lives at a URL the vendor controls, and a local `pnpm test` that
 * reached the network would be a test that fails on a train. It runs when
 * `OCMGR_RENDER_SCHEMA=1` is set; run it by hand before changing the
 * Blueprint (`OCMGR_RENDER_SCHEMA=1 pnpm exec vitest run test/render-schema.test.ts`).
 *
 * A vendored schema would go on passing after Render deprecated a field,
 * which is exactly the failure this is meant to catch. A failed check when
 * the vendor changes something is the point.
 */
import ajv2020 from 'ajv/dist/2020.js';
import ajvFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { read } from './workspace.js';

/**
 * The two bits of Ajv this file uses, and the CommonJS interop to reach them.
 *
 * Both packages are CJS whose export *is* the callable, which TypeScript under
 * `esModuleInterop` types as a namespace — so the value is behind `.default` at
 * runtime on one loader and not on another. Unwrapped once, here, rather than
 * cast at three call sites.
 */
interface Validator {
  (data: unknown): boolean;
  errors?: { instancePath: string; message?: string }[] | null;
}
interface Ajv {
  compile(schema: object): Validator;
}
type AjvConstructor = new (options: { strict: boolean; allErrors: boolean }) => Ajv;

const unwrap = <T>(mod: T): T => (mod as { default?: T }).default ?? mod;
const AjvClass = unwrap(ajv2020 as unknown as AjvConstructor);
const addFormats = unwrap(ajvFormats as unknown as (ajv: Ajv) => void);

const SCHEMA_URL = 'https://render.com/schema/render.yaml.json';
const enabled = process.env.OCMGR_RENDER_SCHEMA === '1';

describe.skipIf(!enabled)('deploy/render.yaml against Render’s schema', () => {
  it('validates', async () => {
    const res = await fetch(SCHEMA_URL, { headers: { accept: 'application/json' } });
    expect(res.ok, `${SCHEMA_URL} answered ${res.status}`).toBe(true);
    const schema = (await res.json()) as Record<string, unknown>;
    // A successful fetch that returns something that is not the schema
    // would otherwise validate everything.
    expect(schema.$id, 'that is not the render.yaml schema').toBe(SCHEMA_URL);

    // `strict: false` because the schema uses keywords Ajv does not police, not
    // because the document is allowed to be loose: the schema itself is
    // `unevaluatedProperties: false`, so an unknown key is still an error.
    const ajv = new AjvClass({ strict: false, allErrors: true });
    addFormats(ajv);
    const validate = ajv.compile(schema);
    const blueprint = parse(read('deploy/render.yaml'));

    const ok = validate(blueprint);
    const errors = (validate.errors ?? [])
      .map((e) => `${e.instancePath || '/'} ${e.message ?? ''}`)
      .join('\n');
    expect(ok, errors).toBe(true);
  });
});
