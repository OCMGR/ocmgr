import { CommunityNetwork, NetworkEvidence, NetworkEvidenceQuery, NetworkQuery } from '@ocmgr/core';
import { communityNetwork, networkEvidence } from '@ocmgr/engine';
import { TOOL_PRIVACY } from '../tool-privacy.js';
import { defineTool, READ } from './shared.js';

export const get_community_network = defineTool({
  name: 'get_community_network',
  privacy: TOOL_PRIVACY.get_community_network,
  title: 'Community connections and bridges',
  description:
    'Members ranked by distinct reply connections or exact normalized betweenness. Verified public replies, root responses and answers only; private or unknown visibility is excluded. Default last 90 days, maximum 366 days; team excluded at both ends unless requested. Accounts resolve to current members. Scores cover the full admitted graph before display selection; large graphs return degree rankings with bridges unavailable. Coverage counts describe collected data, not all provider history.',
  input: NetworkQuery,
  output: CommunityNetwork,
  annotations: READ('Community network'),
  write: false,
  cli: 'ocmgr network graph',
  route: 'GET /v1/network',
  handler: (ctx, input) => ctx.run((tx) => communityNetwork(tx, input)),
});
export const list_network_evidence = defineTool({
  name: 'list_network_evidence',
  privacy: TOOL_PRIVACY.list_network_evidence,
  title: 'Explain community connections',
  description:
    'Paged source activities explaining a member’s incoming and outgoing connections, optionally restricted to one peer. Uses the same interval, source, kind, team and erasure filters as the network. Returns activity UUIDs, connector kinds and validated permalinks, without arbitrary refs, message text or raw provider account IDs. Use successive cursors to export a member’s relationship evidence.',
  input: NetworkEvidenceQuery,
  output: NetworkEvidence,
  annotations: READ('Network evidence'),
  write: false,
  cli: 'ocmgr network evidence',
  route: 'GET /v1/network/evidence',
  handler: (ctx, input) => ctx.run((tx) => networkEvidence(tx, input)),
});
