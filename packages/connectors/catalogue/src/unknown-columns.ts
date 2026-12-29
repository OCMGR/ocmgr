import { ActivityTitle } from '@ocmgr/core';
import type { StreamMapping } from './schema.js';

/** The payload keys the product reads an ID, a name or a status from. */
const ACTIVITY_METADATA = new Set([
  'channel',
  'channel_id',
  'journeyId',
  'milestoneId',
  'repo',
  'rsvpStatus',
  'thread',
  'thread_ref',
]);

/**
 * Whether a header no alias claims keeps its values. On an activity stream they
 * would land in the stored payload, where nobody has said what they hold: a
 * `message_text` column would keep what somebody wrote, permanently (ADR 0007).
 * So only a `title` and the metadata above stay, when `isShortMetadata` allows
 * the value. They are not mapped columns because a mapped cell is part of the
 * hash that identifies an activity with no ID of its own.
 */
export function keepsUnknownColumn(stream: StreamMapping, header: string): boolean {
  if (stream.unknown_columns !== 'custom') return false;
  const key = header.trim();
  return stream.kind !== 'activity' || key === 'title' || ACTIVITY_METADATA.has(key);
}

/** What an ID, a slug or a link is written in; a sentence is not. */
const ID = /^[\w#@$:/.,?&=%~+-]+$/;

/** A sentence under `thread`, or a paragraph under `title`, is a message by another name. */
export function isShortMetadata(key: string, value: string): boolean {
  return ActivityTitle.safeParse(value).success && (key === 'title' || ID.test(value));
}
