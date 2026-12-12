import type { ReplyKind } from '@ocmgr/core';

/** Capability and known acquisition limits are separate from observed row counts. */
function sourceCoverage(kind: string): {
  kinds: ReplyKind[];
  limitation: string | null;
} {
  switch (kind) {
    case 'slack':
      return {
        kinds: ['root_response'],
        limitation:
          'With history enabled, imports page thread replies and polls rotate through older roots. Catch-up latency depends on channel history and rate limits; missing reply permissions are reported by ingestion.',
      };
    case 'slack-export':
      return {
        kinds: ['root_response'],
        limitation: 'Only messages present in the supplied archive.',
      };
    case 'github':
      return {
        kinds: ['reply', 'root_response'],
        limitation:
          'Review replies point to their review-thread root. Discussion comments and replies are paged during imports and daily reconciliation; deleted or inaccessible parents remain unresolved.',
      };
    case 'discourse':
    case 'vanilla':
    case 'verint':
    case 'circle':
    case 'dev':
      return {
        kinds: ['reply', 'root_response'],
        limitation: 'Missing or non-public parent records remain unresolved.',
      };
    case 'bettermode':
      return {
        kinds: ['reply'],
        limitation: 'Only published, attributed posts visible to the source credential.',
      };
    case 'flarum':
    case 'gainsight-cc':
      return {
        kinds: ['root_response'],
        limitation:
          'Responses identify the opening discussion or topic, not an intermediate recipient.',
      };
    case 'stackoverflow':
      return {
        kinds: ['answer', 'reply'],
        limitation:
          'Answers identify the asker. With comments enabled, only explicit reply_to_user recipients create comment edges; daily history sweeps find comments on otherwise inactive posts, subject to quota.',
      };
    case 'discord':
      return {
        kinds: ['reply'],
        limitation:
          'Explicit replies in accessible channels and active/archived threads, including forum and media threads. Private archives are never requested; restricted parents and private active threads are excluded.',
      };
    case 'gradual':
      return {
        kinds: ['root_response'],
        limitation:
          'With forum collection enabled, published posts/comments are paged each cycle and authors are resolved to source user IDs. Comments identify the opening post only; unavailable authors are counted, and unvalidated webhook schemas remain gated.',
      };
    case 'piece:reddit':
      return {
        kinds: ['reply'],
        limitation:
          'Initial imports expand accessible comment trees and omitted children. Polls page the subreddit comments feed, including replies to older submissions; Reddit listing retention and API access limit coverage, and missing parents remain unresolved.',
      };
    case 'piece:youtube':
      return {
        kinds: ['root_response'],
        limitation:
          'Initial imports page all accessible replies. Hourly collection pages replies within the newest 100 threads on the newest 50 uploads; older threads and uploads are outside that live window.',
      };
    case 'generic':
    case 'csv':
      return {
        kinds: [],
        limitation:
          'Only explicitly mapped reply context can contribute; co-participation never implies a recipient.',
      };
    default:
      return {
        kinds: [],
        limitation: 'This source does not currently collect structured reply relationships.',
      };
  }
}

export function networkSourceCoverage(kind: string) {
  const result = sourceCoverage(kind);
  const verified = [
    'discord',
    'slack',
    'slack-export',
    'github',
    'dev',
    'stackoverflow',
    'generic',
    'csv',
  ].includes(kind);
  return {
    ...result,
    limitation: [
      verified
        ? 'Only verified public activity contributes; private, restricted, direct and unknown visibility is excluded.'
        : 'This collector does not yet prove community-wide public visibility; its activity is excluded from the network.',
      result.limitation,
    ]
      .filter(Boolean)
      .join(' '),
  };
}
