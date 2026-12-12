import { expect, it } from 'vitest';
import { z } from 'zod';
import {
  AttemptPage,
  AttemptQuery,
  AttemptView,
  DestinationCreated,
  DestinationCreateInput,
  DestinationField,
  DestinationPatch,
  DestinationTypeView,
  DestinationViewSchema,
} from '../src/destinations.js';

it('documents every destination and attempt field in the public JSON schemas', () => {
  for (const schema of [
    DestinationCreateInput,
    DestinationPatch,
    DestinationField,
    DestinationTypeView,
    DestinationViewSchema,
    DestinationCreated,
    AttemptQuery,
    AttemptView,
    AttemptPage,
  ]) {
    const json = z.toJSONSchema(schema, { io: 'input' });
    for (const [name, property] of Object.entries(json.properties ?? {})) {
      expect((property as { description?: string }).description, name).toBeTruthy();
    }
  }
});
