/**
 * An activity's title: a short label, never what somebody said (ADR 0007).
 *
 * A title is the name of the thing an activity happened on — a topic, a post,
 * a pull request, a talk — and it is stored as `payload.title`, where "Title
 * contains", routing cards and Needs a reply read it. The words of a message
 * are not stored anywhere, so the cap is part of the privacy rule rather than a
 * storage limit: a field that held a paragraph would be a message body by
 * another name.
 *
 * One schema, used by every surface that accepts a title from a caller: the
 * Manual source's metadata envelope and the standard push format's activities
 * (ADR 0037's amendment). REST, MCP and the CLI all reach it through
 * the same push tool, so the error a caller sees is the same everywhere.
 */
import { z } from 'zod';

/** The longest title any caller may push, in characters after trimming. */
export const ACTIVITY_TITLE_MAX_LENGTH = 200;

export const ActivityTitle = z
  .string({ error: 'A title must be a string' })
  .trim()
  .max(ACTIVITY_TITLE_MAX_LENGTH, {
    error: `A title is a short label of at most ${ACTIVITY_TITLE_MAX_LENGTH} characters, such as a topic or post title, never message text`,
  })
  .describe(
    `A short label for what the activity happened on, such as a topic or post title; at most ${ACTIVITY_TITLE_MAX_LENGTH} characters. Never message text.`,
  );
