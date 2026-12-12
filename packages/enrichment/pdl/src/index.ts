import {
  type EnrichmentAdapter,
  EnrichmentField,
  EnrichmentKey,
  mappedResult,
  object,
  type ProviderOptions,
  providerRequest,
} from '@ocmgr/enrichment-core';
/** PDL charges for matches; verification uses its free autocomplete endpoint. */
export function createPdl(options: ProviderOptions = {}): EnrichmentAdapter {
  const origin = 'https://api.peopledatalabs.com';
  return {
    id: 'pdl',
    costRank: 10,
    rateLimit: 100,
    keyKinds: ['email', 'linkedin'],
    fieldsReturned: EnrichmentField.options.filter(
      (field) => !['employees', 'email', 'name'].includes(field),
    ),
    supports: (kind) => kind === 'email' || kind === 'linkedin',
    verify: async (apiKey) => {
      const response = await providerRequest(
        origin,
        '/v5/autocomplete?field=title&text=software&size=1',
        apiKey,
        { method: 'GET' },
        options,
      );
      return response.status === 200;
    },
    lookup: async (input, apiKey) => {
      const key = EnrichmentKey.parse(input);
      const response = await providerRequest(
        origin,
        '/v5/person/enrich',
        apiKey,
        {
          method: 'POST',
          body: { [key.kind === 'email' ? 'email' : 'profile']: key.value, min_likelihood: 6 },
        },
        options,
      );
      if (response.status === 404) return null;
      const envelope = object(response.body);
      const person = object(envelope.data);
      if (typeof envelope.likelihood === 'number' && envelope.likelihood < 6) return null;
      return mappedResult(
        {
          title: person.job_title,
          company: person.job_company_name,
          location_city: person.location_locality,
          location_country: person.location_country,
          url: person.linkedin_url,
          // PDL's employee_count counts PDL profiles, not employer headcount.
        },
        person.job_company_website,
      );
    },
  };
}
