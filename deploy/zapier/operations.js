const { createHash, createHmac, timingSafeEqual } = require('node:crypto');

function origin(z, bundle) {
  let url;
  try {
    url = new URL(bundle.authData.baseUrl);
  } catch {
    throw new z.errors.Error('Enter your public HTTPS OCMGR address.', 'InvalidHost', 400);
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    url.hostname === 'localhost' ||
    url.hostname.endsWith('.localhost') ||
    url.hostname.startsWith('127.') ||
    url.hostname === '[::1]'
  )
    throw new z.errors.Error(
      'Use the public HTTPS origin only, without a path, credentials or query.',
      'InvalidHost',
      400,
    );
  return url.origin;
}
async function request(
  z,
  bundle,
  path,
  { method = 'GET', body, params, notFound = false, notFoundHint } = {},
) {
  const response = await z.request({
    url: origin(z, bundle) + path,
    method,
    headers: {
      Authorization: `Bearer ${bundle.authData.apiKey}`,
      'Content-Type': 'application/json',
      'X-OCMGR-Client': 'zapier',
    },
    ...(body ? { body } : {}),
    ...(params ? { params } : {}),
    redirect: 'error',
    skipThrowForStatus: true,
  });
  if (response.status === 404 && notFound) return null;
  /*
   * 429 is not handled here, and must not be.
   *
   * `throwForThrottling` is one of the platform's own after-middlewares
   * (`create-app-request-client.js`) and it runs *before* any of this: it reads
   * `Retry-After` off the response and raises `ThrottledError` with that delay,
   * which is exactly what OCMGR's limiter sets (`apps/api/src/rate-limit.ts`).
   * `skipThrowForStatus` does not disable it — only
   * `throwForThrottlingEarly: false` would, and nothing here sets that. A
   * branch below this line would never run.
   */
  if (response.status === 401 || response.status === 403)
    throw new z.errors.Error(
      bundle.authData.automationRoute
        ? 'Check the automation ID and its paired reporting credential.'
        : 'Reconnect using an OCMGR API key with read and write scopes.',
      'AuthenticationError',
      response.status,
    );
  const message =
    response.data?.error?.message ??
    // `/community/v1` answers in Common Room's shape: `reason` is a closed
    // vocabulary (`error`, `not-found`, …) and the sentence is in `message`.
    response.data?.message ??
    response.data?.reason ??
    'OCMGR request failed. Check the action input and instance health.';
  /*
   * An erased contact (ADR 0016) is permanent: every retry, Autoreplay
   * included, gets the same 409, and a run of errored steps is what makes
   * Zapier switch a Zap off. `HaltedError` stops this run and nothing else;
   * the message still names the erasure in the Zap's history.
   */
  if (response.status === 409 && isErasure(response.data, message))
    throw new z.errors.HaltedError(message);
  // Only Datum's own refusals of a run or member get the hint. A missing route
  // or a proxy's 404 is not a wrong mapping.
  const hint =
    notFoundHint &&
    response.status === 404 &&
    response.data?.error?.code === 'NOT_FOUND' &&
    typeof message === 'string' &&
    /^(Item unavailable\.|no member \S+ in this workspace)$/.test(message)
      ? ` ${notFoundHint}`
      : '';
  if (response.status >= 400)
    throw new z.errors.Error(`${message}${hint}`, 'OcmgrError', response.status);
  return response.data;
}
/**
 * `/v1` names the member in `error.details`, `/community/v1` in a top-level
 * `details` beside Common Room's closed `reason`. The sentence is matched only
 * for a server older than that marker.
 */
function isErasure(data, message) {
  return (
    typeof data?.error?.details?.erasedMemberId === 'string' ||
    typeof data?.details?.erasedMemberId === 'string' ||
    / was erased on \S+; erasure is permanent$/.test(String(message))
  );
}
const field = (key, label, extra = {}) => ({ key, label, type: 'string', ...extra });
/**
 * Deliberately looser than the server's `z.uuid()`: this only has to recognise
 * values that *cannot* be an id, and anything shaped like one is still the
 * server's to accept or refuse.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const lookupFields = [
  field('memberId', 'OCMGR Contact ID', {
    helpText: 'Use the ID from a previous OCMGR step, or supply the lookup fields below.',
  }),
  field('lookupType', 'Find Contact By', {
    choices: ['email', 'github', 'linkedin', 'twitter', 'discord'],
  }),
  field('lookupValue', 'Email or Social Handle'),
];
/** Everything Get Contact renders. Nothing else may ask for a `fields` group. */
const CONTACT_FIELDS = 'profile,emails,urls,custom';
/**
 * The contact a step is about — by id, or by one email or social handle.
 *
 * `fields` is **omitted** unless a caller asks for it, and that is the whole
 * point of the parameter. `GET /v1/members/{id}` returns no address, no URL and
 * no profile without the opt-in (AGENTS.md: "reads are minimal by default"),
 * and every write action here — a note, a tag, a custom field, a segment — needs
 * nothing from this but an id. Asking anyway would put the member's whole
 * golden record through Zapier's `log-response` middleware, which stores a
 * response body against the Zap's run history: tagging somebody "champion"
 * would copy their email addresses, bio and location into a third party's logs
 * on every run without needing them.
 *
 * `detail` carries the payload the id branch already fetched, so a search does
 * not read the same member twice.
 */
async function resolveContact(z, bundle, fields) {
  const { memberId, lookupType, lookupValue } = bundle.inputData;
  if (memberId) {
    /*
     * `notFound: true` only turns a 404 into an empty result. A Contact ID that
     * is not a UUID — a Common Room numeric id pasted from a migrated Zap, say —
     * would cause a Zod 400 on `GET /v1/members/{id}`. Reject it here so writes
     * report ContactNotFound and searches return an empty result.
     */
    const contactId = String(memberId).trim();
    if (!UUID.test(contactId)) return [];
    const data = await request(z, bundle, `/v1/members/${contactId}`, {
      ...(fields === undefined ? {} : { params: { fields } }),
      notFound: true,
    });
    if (!data) return [];
    const id = data.id ?? data.memberId ?? contactId;
    return [{ id, member_id: id, ...(fields === undefined ? {} : { detail: data }) }];
  }
  if (!['email', 'github', 'linkedin', 'twitter', 'discord'].includes(lookupType) || !lookupValue)
    throw new z.errors.Error(
      'Supply a Contact ID or an email/social lookup.',
      'MissingContact',
      400,
    );
  const contacts = await request(z, bundle, '/community/v1/members/ids', {
    params: { [lookupType]: lookupValue },
  });
  if (!Array.isArray(contacts))
    throw new z.errors.Error('Unexpected contact response.', 'InvalidResponse', 502);
  if (contacts.length > 1)
    throw new z.errors.Error(
      'Several people match. Review the identities in OCMGR and use a specific Contact ID.',
      'AmbiguousContact',
      409,
    );
  return contacts.map((contact) => ({ id: contact.member_id }));
}
async function contactId(z, bundle) {
  const contacts = await resolveContact(z, bundle);
  if (!contacts.length)
    throw new z.errors.Error(
      'No contact found. Add the contact first or check the lookup.',
      'ContactNotFound',
      404,
    );
  return contacts[0].id;
}
// Every lookup returns the same field names, including exact-ID searches after merges.
async function find(z, bundle) {
  const matches = await resolveContact(z, bundle, CONTACT_FIELDS);
  if (!matches.length) return [];
  const id = matches[0].id;
  // The id branch has already read the member with these groups; only the
  // email/social lookup, which answers from `/community/v1`, still needs this.
  const data =
    matches[0].detail ??
    (await request(z, bundle, `/v1/members/${encodeURIComponent(id)}`, {
      params: { fields: CONTACT_FIELDS },
      notFound: true,
    }));
  if (!data) return [];
  const activities = await request(z, bundle, '/v1/activity', {
    params: { member_id: id, limit: 1 },
  });
  const first = (v) => (Array.isArray(v) ? v[0] : v);
  const p = data.profile ?? {};
  const custom = Object.fromEntries((data.customFields ?? []).map((f) => [f.key, f.value]));
  const refs = Array.isArray(p.xref) ? p.xref : p.xref ? [p.xref] : [];
  const social = (kind) => {
    for (const ref of refs) {
      if (kind === 'github') {
        // Legacy github:<number> may identify an account. Only the
        // dedicated login namespace proves a numeric handle.
        if (/^github-login:\d+$/.test(ref)) return ref.slice('github-login:'.length);
        if (/^github:\d+$/.test(ref)) continue;
      }
      if (ref.startsWith(`${kind}:`)) return ref.slice(kind.length + 1);
    }
  };
  return [
    {
      id: data.memberId,
      member_id: data.memberId,
      fullName: data.name,
      activities_count: data.activityCount,
      avatar: first(p.avatar_url),
      bio: first(p.bio),
      organization: first(p.company),
      organization_domain: custom.companyDomain,
      title: first(p.title),
      role: custom.roleAtCompany,
      first_seen: data.firstSeen,
      last_active: activities.events?.[0]?.occurredAt,
      location: {
        city: first(p.location_city),
        country: first(p.location_country),
        region: custom.region,
        raw: custom.rawLocation ?? first(p.location),
      },
      member_tags: data.tags,
      segments: data.segments,
      custom_fields: data.customFields,
      emails: data.emails,
      urls: data.urls,
      github: social('github'),
      linkedin: social('linkedin'),
      twitter: social('twitter'),
      discord: social('discord'),
      common_room_member_url: `${origin(z, bundle)}/members/${data.memberId}`,
    },
  ];
}
const personFields = [
  field('userId', 'Source User ID', {
    required: true,
    helpText: 'Stable account ID from the source; reuse it for updates and activities.',
  }),
  ...[
    'fullName',
    'email',
    'username',
    'firstName',
    'lastName',
    'avatarUrl',
    'bio',
    'companyName',
    'companyDomain',
    'titleAtCompany',
    'roleAtCompany',
    'country',
    'city',
    'region',
    'rawLocation',
    'github',
    'linkedin',
    'twitter',
  ].map((key) =>
    field(
      key,
      key.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase()),
    ),
  ),
];
function person(input) {
  const result = { id: input.userId };
  for (const item of personFields) {
    const value = input[item.key];
    if (value === undefined || value === '' || item.key === 'userId') continue;
    result[item.key] = ['github', 'linkedin', 'twitter'].includes(item.key)
      ? { type: 'handle', value }
      : value;
  }
  return result;
}
const source = field('destinationSourceId', 'Source ID', {
  required: true,
  helpText:
    'Choose a stable name for this incoming signal, for example zapier-events. A source is created on first use. Use a different ID for each upstream system.',
});
const sample = { id: '00000000-0000-4000-8000-000000000001', status: 'accepted' };
function action(key, label, description, inputFields, perform, outputSample = sample) {
  return {
    key,
    noun: 'Contact',
    display: { label, description },
    operation: { inputFields, perform, sample: outputSample, outputFields: [field('id', 'ID')] },
  };
}
const noteFields = [
  field('body', 'Note', { required: true, type: 'text' }),
  field('eventId', 'Note Event ID', {
    required: true,
    helpText:
      'Unique ID for this note from the trigger. Reuse on retries; distinct notes need distinct IDs.',
  }),
];
// Keep the input reference stable across merges, even when the resolved
// member changes. Strip leading @ only for social handles.
function contactNoteReference({ memberId, lookupType, lookupValue }) {
  if (memberId) return String(memberId).trim().toLowerCase();
  const value = String(lookupValue).trim().toLowerCase();
  return [lookupType, lookupType === 'email' ? value : value.replace(/^@+/, '')];
}
async function note(z, bundle, targetType, targetId, reference) {
  const key = createHash('sha256')
    .update(JSON.stringify(['zapier', targetType, reference, bundle.inputData.eventId]))
    .digest('hex');
  return request(z, bundle, '/v1/notes', {
    method: 'POST',
    body: { targetType, targetId, body: bundle.inputData.body, requestId: key },
  });
}
const segment = field('segment', 'Segment', { required: true, dynamic: 'segments.id.name' });
function segmentReference(z, bundle) {
  const value = String(bundle.inputData.segment ?? '').trim();
  if (!value) throw new z.errors.Error('Choose a segment.', 'MissingSegment', 400);
  return value;
}
/**
 * Resolve the note's destination and the spelling used on retries.
 *
 * The dropdown supplies IDs directly. Resolve mapped names to IDs for older
 * servers too. The list matches substrings and pages alphabetically, so an
 * exact match can follow hundreds of partial matches.
 */
async function segmentNoteTarget(z, bundle) {
  const value = segmentReference(z, bundle);
  if (UUID.test(value)) return { id: value, reference: value.toLowerCase() };
  const name = value.toLowerCase();
  let match;
  let cursor;
  do {
    const data = await request(z, bundle, '/v1/segments', {
      params: { query: value, limit: 200, ...(cursor ? { cursor } : {}) },
    });
    for (const row of data?.segments ?? []) {
      if (String(row.name).toLowerCase() !== name) continue;
      if (match && match.id !== row.id)
        throw new z.errors.Error(
          `Several segments are called ${value}. Use the segment ID.`,
          'AmbiguousSegment',
          409,
        );
      match = row;
    }
    cursor = data?.nextCursor;
  } while (cursor);
  if (!match?.id)
    throw new z.errors.Error(
      `No segment is called ${value}. Choose one from the dropdown, or use its ID.`,
      'SegmentNotFound',
      404,
    );
  // Preserve existing retry keys for Zaps using the stored segment name.
  return { id: match.id, reference: match.name };
}
const creates = {
  report_workflow_progress: reportAction(false),
  finish_workflow: reportAction(true),
  report_community_action: communityAction(),
  add_contact: action(
    'add_contact',
    'Add or Update Contact From Third Party Signal',
    'Add source-reported contact data. Existing source IDs update the same account; uncertain identity links go to review.',
    [source, ...personFields],
    async (z, bundle) => {
      const data = await request(
        z,
        bundle,
        '/community/v1/source/' +
          encodeURIComponent(bundle.inputData.destinationSourceId) +
          '/user',
        { method: 'POST', body: person(bundle.inputData) },
      );
      return { ...data, id: data.memberId ?? data.identityId ?? bundle.inputData.userId };
    },
  ),
  add_activity: action(
    'add_activity',
    'Add Activity From Third Party Signal',
    'Record one uniquely identified community activity and its source contact.',
    [
      source,
      ...personFields,
      field('activityId', 'Activity ID', { required: true }),
      field('activityType', 'Activity Type', { required: true, dynamic: 'activity_types.id.name' }),
      field('timestamp', 'Activity Time', { type: 'datetime', required: true }),
      field('url', 'Activity URL'),
      field('activityTitle', 'Activity Title'),
    ],
    async (z, bundle) => {
      const i = bundle.inputData;
      const body = {
        id: i.activityId,
        activityType: i.activityType,
        user: person(i),
        timestamp: i.timestamp,
        ...(i.url ? { url: i.url } : {}),
        ...(i.activityTitle ? { activityTitle: { type: 'text', value: i.activityTitle } } : {}),
      };
      const data = await request(
        z,
        bundle,
        `/community/v1/source/${encodeURIComponent(i.destinationSourceId)}/activity`,
        { method: 'POST', body },
      );
      return { ...data, id: data.inbound_event_id ?? i.activityId };
    },
  ),
  add_contact_note: action(
    'add_contact_note',
    'Add Note to Contact',
    'Append an attributed note to a contact, safely retrying the same event.',
    [...lookupFields, ...noteFields],
    async (z, b) => note(z, b, 'member', await contactId(z, b), contactNoteReference(b.inputData)),
  ),
  add_contact_tags: action(
    'add_contact_tags',
    'Add Tags to Contact',
    'Add one or more existing tags to a contact.',
    [
      ...lookupFields,
      field('tags', 'Tags', { list: true, required: true, dynamic: 'tags.id.name' }),
    ],
    async (z, b) => {
      const id = await contactId(z, b),
        tags = Array.isArray(b.inputData.tags) ? b.inputData.tags : [b.inputData.tags];
      if (tags.length > 200)
        throw new z.errors.Error('At most 200 tags per action.', 'TooManyTags', 400);
      for (const tag of tags)
        await request(z, b, `/v1/members/${encodeURIComponent(id)}/tags`, {
          method: 'POST',
          body: { tag },
        });
      return { id, tags };
    },
    { id: sample.id, tags: ['champion'] },
  ),
  update_contact_field: action(
    'update_contact_field',
    'Update a Contact Custom Field',
    'Set the value of an existing contact custom field.',
    [
      ...lookupFields,
      field('field', 'Custom Field', {
        required: true,
        dynamic: 'custom_fields.id.name',
        helpText: 'Choose from the dropdown, or map the field’s key or its OCMGR ID.',
      }),
      field('value', 'Value', {
        required: true,
        helpText: 'Use the field’s existing type: ISO date, true/false, number, or text.',
      }),
    ],
    async (z, b) => {
      /*
       * `SetCustomFieldInput.field` takes a key *or* an id. Check the catalogue
       * because `setCustomField` *defines* a field whose key nobody has used:
       * an unchecked typo here would quietly invent a near-duplicate column
       * on somebody's community. The contact and field list are independent
       * reads, so they can run concurrently.
       */
      const wanted = String(b.inputData.field ?? '').trim();
      const [id, catalogue] = await Promise.all([
        contactId(z, b),
        request(z, b, '/v1/custom-fields', { params: { entity_type: 'contact' } }),
      ]);
      const fields = catalogue?.fields ?? [];
      const fieldId = UUID.test(wanted) ? wanted.toLowerCase() : wanted;
      const match = fields.find((f) => f.id === fieldId) ?? fields.find((f) => f.key === wanted);
      if (!match)
        throw new z.errors.Error(
          'Choose an existing contact custom field, by name, key or ID.',
          'UnknownField',
          400,
        );
      const data = await request(z, b, `/v1/members/${encodeURIComponent(id)}/custom-fields`, {
        method: 'POST',
        body: { field: match.key, value: String(b.inputData.value) },
      });
      return { ...data, id };
    },
  ),
  add_contact_to_segment: action(
    'add_contact_to_segment',
    'Add Contact to Segment',
    'Add a contact to a segment and optionally update their status.',
    [
      ...lookupFields,
      segment,
      field('status', 'Status', { helpText: 'Omit to preserve the current status.' }),
    ],
    async (z, b) => {
      const segmentId = segmentReference(z, b);
      const memberId = await contactId(z, b);
      if (b.inputData.status !== undefined && b.inputData.status !== '') {
        const data = await request(
          z,
          b,
          '/v1/segments/' +
            encodeURIComponent(segmentId) +
            '/members/' +
            encodeURIComponent(memberId) +
            '/status',
          { method: 'POST', body: { status: b.inputData.status } },
        );
        return { ...data, id: memberId };
      }
      const data = await request(z, b, `/v1/segments/${encodeURIComponent(segmentId)}/members`, {
        method: 'POST',
        body: { member_ids: [memberId] },
      });
      return { ...data, id: memberId };
    },
  ),
  add_segment_note: action(
    'add_segment_note',
    'Add Note to Segment',
    'Append a dated, attributed note to a segment.',
    [segment, ...noteFields],
    async (z, b) => {
      const { id, reference } = await segmentNoteTarget(z, b);
      return note(z, b, 'segment', id, reference);
    },
  ),
};
function dropdown(
  key,
  path,
  collection,
  { paginated = false, transform = (row) => ({ id: row.id, name: row.name }) } = {},
) {
  return {
    key,
    noun: 'Option',
    display: {
      label: key.replaceAll('_', ' '),
      description: 'Load workspace options.',
      hidden: true,
    },
    operation: {
      canPaginate: paginated,
      perform: async (z, b) => {
        const cursor = paginated && b.meta?.page > 0 ? await z.cursor.get() : undefined;
        if (b.meta?.page > 0 && !cursor) return [];
        const options = paginated ? { params: { limit: 200, ...(cursor ? { cursor } : {}) } } : {};
        const data = await request(z, b, path, options);
        if (paginated) await z.cursor.set(data.nextCursor ?? '');
        return (collection ? data[collection] : data).map(transform);
      },
      sample: { id: 'option-id', name: 'Example' },
      outputFields: [field('id', 'ID'), field('name', 'Name')],
    },
  };
}
function automationRoute(z, b) {
  const subscription = b.authData.automationRoute;
  if (!subscription)
    throw new z.errors.Error(
      'Connect a Datum automation with its destination ID and report-only key.',
      'MissingRoute',
      400,
    );
  return subscription;
}
function callback(z, b, body) {
  const subscription = automationRoute(z, b);
  return request(z, b, '/v1/automations/callback', {
    method: 'POST',
    body: { ...body, subscription },
  });
}
const sampleEvent = {
  id: 'sample_delivery',
  topic: 'member.created',
  member_ref: 'example_member',
  event_id: 'sample_event',
  event: 'A member joined the community.',
};
function reportAction(final) {
  const key = final ? 'finish_workflow' : 'report_workflow_progress';
  return {
    key,
    noun: 'Workflow',
    display: {
      label: final ? 'Finish Workflow' : 'Report Workflow Progress',
      description: final
        ? 'Reports the outcome of this path to Datum.'
        : 'Reports a selected step to Datum.',
    },
    operation: {
      inputFields: [
        field('delivery', 'Delivery ID from New Datum Event', { required: true }),
        ...(final ? [] : [field('step', 'Step key (for example step_1)', { required: true })]),
        field('state', 'Result', {
          required: true,
          choices: final
            ? ['completed', 'failed', 'skipped']
            : ['running', 'waiting', 'completed', 'failed', 'skipped'],
        }),
        field('reason', 'Reason', {
          choices: [
            'approval_required',
            'input_required',
            'connection',
            'rejected',
            'timeout',
            'blocked',
            'unknown',
          ],
        }),
      ],
      perform: async (z, b) => {
        const { delivery, step, state, reason } = b.inputData;
        if (delivery === sampleEvent.id) return { id: 'sample_run', state };
        const data = await callback(z, b, {
          action: 'checkpoint',
          delivery,
          final,
          state,
          ...(!final ? { step } : {}),
          ...(reason ? { reason } : {}),
          checkpoint_id: `${final ? 'finish' : step}_${state}${reason ? `_${reason}` : ''}`,
        });
        return { id: data.run_id, state };
      },
      sample: { id: 'sample_run', state: 'completed' },
      outputFields: [field('id', 'Run ID'), field('state', 'Result')],
    },
  };
}
function communityAction() {
  const sample = { id: 'sample_action', run_id: 'sample_run', kind: 'welcome', state: 'succeeded' };
  return {
    key: 'report_community_action',
    noun: 'Community Action',
    display: {
      label: 'Report Community Action',
      description: 'Records a member action on a paired Datum run. This step sends no messages.',
    },
    operation: {
      inputFields: [
        field('run_id', 'Run ID from Report Workflow Progress', { required: true }),
        field('member_ref', 'Member reference from New Datum Event', { required: true }),
        field('kind', 'Action type', {
          required: true,
          choices: [
            'invitation',
            'thanks',
            'welcome',
            'resource',
            'shortlist',
            'team_card',
            'profile_sync',
            'contact',
            'decision',
          ],
        }),
        field('state', 'Action result', {
          required: true,
          choices: [
            'proposed',
            'approved',
            'declined',
            'attempted',
            'succeeded',
            'failed',
            'unknown',
          ],
        }),
        field('action_key', 'Action key', {
          required: true,
          helpText:
            'Name this action within the run, for example welcome_email. Keep it the same for updates and retries. Use a different name for a second action.',
        }),
        field('update_key', 'Update key', {
          helpText:
            'Defaults to the action result. For another attempt with the same result, give the update a new key. Reuse it on retries.',
        }),
      ],
      perform: async (z, b) => {
        automationRoute(z, b);
        const { run_id, member_ref, kind, state, action_key, update_key } = b.inputData;
        // Only the complete inert sample may bypass the API. A mixed mapping
        // should fail visibly rather than silently losing a live report.
        if (run_id === sample.run_id && member_ref === sampleEvent.member_ref)
          return { ...sample, kind, state };
        const member = /^\{\{datum:([^{}]+)\}\}$/.exec(member_ref)?.[1] ?? member_ref;
        if (!UUID.test(run_id) || !UUID.test(member) || !action_key?.trim())
          throw new z.errors.Error(
            'Map Run ID and Member reference from the same workflow run and enter an action key.',
            'InvalidAction',
            400,
          );
        // Scope the operation to a run. Only the update identity changes
        // when the same action progresses from attempted to succeeded.
        const operation_key = createHash('sha256')
          .update(JSON.stringify(['zapier', run_id.toLowerCase(), action_key.trim()]))
          .digest('hex');
        const update_id = createHash('sha256')
          .update(JSON.stringify([operation_key, update_key?.trim() || state]))
          .digest('hex');
        const data = await request(z, b, '/v1/community-actions', {
          method: 'POST',
          body: { run_id, member_id: member, kind, state, operation_key, update_id },
          // Datum gives one answer for a wrong run, a wrong member and a destination
          // that is off, so that a reporting key cannot look up members. The hint
          // names all three.
          notFoundHint:
            'Check that Run ID comes from Report Workflow Progress and Member reference comes from New Datum Event in this Zap. All three steps must use the same connection, and the destination must be on in Datum.',
        });
        return { id: data.id, run_id: data.run_id, kind: data.kind, state: data.state };
      },
      sample,
      outputFields: [
        field('id', 'Action ID'),
        field('run_id', 'Run ID'),
        field('kind', 'Action type'),
        field('state', 'Action result'),
      ],
    },
  };
}
const triggers = {
  new_datum_event: {
    key: 'new_datum_event',
    noun: 'Event',
    display: {
      label: 'New Datum Event',
      description: 'Triggers when a paired Datum destination sends a community event.',
    },
    operation: {
      type: 'hook',
      performSubscribe: async (z, b) => {
        const data = await callback(z, b, { action: 'subscribe', hook_url: b.targetUrl });
        return { id: data.hook_id };
      },
      performUnsubscribe: async (z, b) =>
        callback(z, b, { action: 'unsubscribe', hook_id: b.subscribeData.id }),
      performList: async () => [sampleEvent],
      perform: async (z, b) => {
        const data = b.cleanedRequest;
        if (b.meta?.isLoadingSample) return [sampleEvent];
        if (
          !data ||
          data.test ||
          data.subscription !== b.authData.automationRoute ||
          !/^rd_[A-Za-z0-9_-]+$/.test(data.id)
        )
          return [];
        if (
          !b.subscribeData?.id ||
          typeof data.signature !== 'string' ||
          !/^[a-f0-9]{64}$/.test(data.signature)
        )
          return [];
        const digest = createHmac('sha256', b.subscribeData.id)
          .update(
            JSON.stringify([
              data.id,
              data.subscription,
              data.topic,
              data.event_id,
              data.member_ref,
              data.event,
            ]),
          )
          .digest();
        if (!timingSafeEqual(digest, Buffer.from(data.signature, 'hex'))) return [];
        const result = await callback(z, b, { action: 'claim', delivery: data.id });
        if (!result.proceed) return [];
        return [
          {
            id: data.id,
            event_id: data.event_id,
            member_ref: data.member_ref,
            topic: data.topic,
            event: data.event,
          },
        ];
      },
      sample: sampleEvent,
      outputFields: [
        field('id', 'Delivery ID'),
        field('event_id', 'Event ID'),
        field('topic', 'Event topic'),
        field('member_ref', 'Member reference'),
        field('event', 'Event summary'),
      ],
    },
  },
  segments: dropdown('segments', '/v1/segments', 'segments', { paginated: true }),
  tags: dropdown('tags', '/v1/tags', 'tags', { paginated: true }),
  custom_fields: dropdown('custom_fields', '/v1/custom-fields?entity_type=contact', 'fields', {
    transform: (row) => ({
      id: row.key,
      name: row.name,
    }),
  }),
  // `displayName` is what the compat route returns (`apps/api/src/compat/
  // activity-types.ts`); using `name` would leave dropdown options showing
  // raw ids such as "support_ticket_opened".
  activity_types: dropdown('activity_types', '/community/v1/activityTypes', null, {
    transform: (row) => ({
      id: row.id,
      name: row.displayName ?? row.name ?? row.id,
    }),
  }),
};
const searches = {
  get_contact: {
    key: 'get_contact',
    noun: 'Contact',
    display: {
      label: 'Get a Contact',
      description:
        'Find a contact by OCMGR ID, email or social account. Ambiguous matches require review.',
    },
    operation: {
      inputFields: lookupFields,
      perform: find,
      sample: {
        id: sample.id,
        member_id: sample.id,
        fullName: 'Ada Example',
        activities_count: 12,
        member_tags: ['champion'],
        segments: [],
      },
      outputFields: [
        field('id', 'Contact ID'),
        field('fullName', 'Full Name'),
        field('activities_count', 'Activity Count', { type: 'integer' }),
        field('avatar', 'Avatar'),
        field('organization', 'Organization'),
        field('organization_domain', 'Organization Domain'),
        field('role', 'Role'),
        field('location__city', 'City'),
        field('location__country', 'Country'),
        field('location__region', 'Region'),
        { key: 'segments', children: [field('id', 'Segment ID'), field('name', 'Segment Name')] },
        {
          key: 'custom_fields',
          children: [field('key', 'Field Key'), field('value', 'Field Value')],
        },
        field('emails', 'Emails', { list: true }),
        field('urls', 'URLs', { list: true }),
        field('title', 'Title'),
        field('first_seen', 'First Seen', { type: 'datetime' }),
        field('last_active', 'Last Active', { type: 'datetime' }),
        field('member_tags', 'Tags', { list: true }),
        field('github', 'GitHub'),
        field('linkedin', 'LinkedIn'),
        field('twitter', 'Twitter'),
        field('common_room_member_url', 'Contact URL'),
      ],
    },
  },
};
const authentication = {
  type: 'custom',
  fields: [
    field('baseUrl', 'OCMGR Instance URL', {
      required: true,
      helpText:
        'Your hosted or self-hosted public HTTPS address, for example https://community.example.com. No trailing path.',
    }),
    field('automationRoute', 'Automation destination ID', {
      required: false,
      helpText:
        'Use a separate connection with a paired report-only key for New Datum Event, workflow progress and Report Community Action. Leave blank for contact operations.',
    }),
    field('apiKey', 'API Key', {
      required: true,
      type: 'password',
      helpText:
        'In Settings → Access, choose Workflow reports only for a paired automation or read and write access for contact operations. See [connection instructions](https://ocmgr.com/docs/events/zapier).',
    }),
  ],
  /*
   * Every action in this app writes, so reject read-only keys on the connection
   * screen before a Zap can fail on its first run. `/api/v2/me` reports the
   * widest scope the caller holds as a role: `viewer` is read-only, `member`
   * is read+write, `admin` is both and more.
   */
  test: async (z, b) => {
    if (b.authData.automationRoute) {
      await callback(z, b, { action: 'verify' });
      return { communityName: `Datum workflow ${b.authData.automationRoute}` };
    }
    const status = await request(z, b, '/community/v1/api-token-status');
    const me = await request(z, b, '/api/v2/me');
    const role = me?.data?.role ?? me?.role;
    if (role === 'viewer')
      throw new z.errors.Error(
        'This API key can only read. Create one with read and write access in OCMGR under Settings → Access → Create API key.',
        'AuthenticationError',
        403,
      );
    return status;
  },
  connectionLabel: '{{bundle.inputData.communityName}}',
};
module.exports = { authentication, creates, searches, triggers, request };
