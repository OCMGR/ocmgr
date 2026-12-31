import {
  type EnrichmentAdapter,
  EnrichmentField,
  EnrichmentKey,
  mappedResult,
  object,
  type ProviderOptions,
  providerRequest,
  textValue,
} from '@ocmgr/enrichment-core';

function unlessBlank(value: unknown, fallback: unknown): unknown {
  return value == null || (typeof value === 'string' && !value.trim()) ? fallback : value;
}

export function createApollo(options: ProviderOptions = {}): EnrichmentAdapter {
  const origin = 'https://api.apollo.io';
  return {
    id: 'apollo',
    costRank: 20,
    rateLimit: 60,
    keyKinds: ['email', 'linkedin'],
    fieldsReturned: EnrichmentField.options.filter((field) => !['email', 'name'].includes(field)),
    supports: (kind) => kind === 'email' || kind === 'linkedin',
    verify: async (apiKey) => {
      const response = await providerRequest(
        origin,
        '/api/v1/auth/health',
        apiKey,
        { method: 'GET' },
        options,
      );
      const value = object(response.body);
      return value.healthy === true && value.is_logged_in === true;
    },
    lookup: async (input, apiKey) => {
      const key = EnrichmentKey.parse(input);
      const response = await providerRequest(
        origin,
        '/api/v1/people/match',
        apiKey,
        {
          method: 'POST',
          body: {
            [key.kind === 'email' ? 'email' : 'linkedin_url']: key.value,
            reveal_personal_emails: false,
            reveal_phone_number: false,
            run_waterfall_email: false,
            run_waterfall_phone: false,
          },
        },
        options,
      );
      if (response.status === 404) return null;
      const envelope = object(response.body);
      const confidence = textValue(envelope.match_confidence)?.toLowerCase();
      if (confidence === 'none' || confidence === 'low') return null;
      const person = object(envelope.person),
        organisation = object(person.organization);
      return mappedResult(
        {
          title: person.title,
          company: unlessBlank(person.organization_name, organisation.name),
          location_city: person.city,
          location_country: person.country,
          url: person.linkedin_url,
          employees: organisation.estimated_num_employees,
        },
        unlessBlank(organisation.primary_domain, organisation.website_url),
      );
    },
  };
}
