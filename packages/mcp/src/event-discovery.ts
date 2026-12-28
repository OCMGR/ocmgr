/** An unknown JSON value as an object, or an empty one. */
export function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/**
 * The catalogue repeats the payload on every event, and a saved filter's schema
 * is recursive, so the exact schemas come to several hundred kilobytes.
 * Advertise the field types and leave exact validation to McpEventData. No part
 * of the subscription input is simplified.
 */
export function discoveryPayloadSchema(source: unknown) {
  const schema = fields(source);
  const properties = Object.fromEntries(
    Object.entries(fields(schema.properties)).map(([name, value]) => {
      const field = fields(value);
      if (name === 'segment_filter' || name === 'organisation_set_filter')
        return [name, { type: ['object', 'null'] }];
      if (name === 'counts')
        return [name, { type: 'object', additionalProperties: { type: 'integer', minimum: 0 } }];
      if (name === 'reporting') return [name, { type: 'object' }];
      if (field.type === 'array') {
        const items = fields(field.items);
        if (items.type)
          return [name, { type: 'array', items: { type: items.type, format: items.format } }];
      }
      if (field.type === 'boolean') return [name, { type: 'boolean' }];
      if (field.type === 'string') return [name, { type: 'string', format: field.format }];
      return [name, value];
    }),
  );
  return {
    type: 'object',
    properties,
    required: schema.required,
    additionalProperties: schema.additionalProperties,
  };
}
