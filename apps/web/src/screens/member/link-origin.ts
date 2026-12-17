import type { LinkExplanation } from '../../api/client.js';
import { dayMonthYear } from '../../lib/language.js';

// A manual merge can also be requested by an integration. The method alone
// does not say who made the decision.
export function linkOrigin(link: LinkExplanation) {
  switch (link.createdBy.type) {
    case 'api':
      return 'API';
    case 'import':
      return 'import';
    case 'user':
    case 'operator':
      return 'manual';
    case 'system':
      return link.method === 'manual' ? 'manual' : 'automatic';
    default:
      return 'unknown';
  }
}

export function linkCredit(link: LinkExplanation, userId: string | undefined) {
  const actor = link.createdBy;
  const day = dayMonthYear(link.createdAt);
  switch (linkOrigin(link)) {
    case 'API':
      return `Linked via API · ${day}`;
    case 'import':
      return `Linked by import · ${day}`;
    case 'automatic':
      return `Merged automatically · ${day}`;
    case 'manual': {
      if (actor.type === 'operator')
        return `Linked by ${actor.id ?? 'Operator'} (terminal) · ${day}`;
      if (actor.type === 'user' && actor.id)
        return `Linked by ${actor.id === userId ? 'you' : 'a teammate'} · ${day}`;
      return `Linked manually · ${day}`;
    }
    default:
      return `Linked · ${day}`;
  }
}
