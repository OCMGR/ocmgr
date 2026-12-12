import { z } from 'zod';

const Id = z.string().regex(/^[a-z0-9]{1,32}$/);
const Fullname = z.string().regex(/^t[13]_[a-z0-9]{1,32}$/);
const LIMIT = 100000;
const State = z.strictObject({
  after: z
    .string()
    .regex(/^t3_[a-z0-9]{1,32}$/)
    .nullable(),
  done: z.boolean(),
  posts: z.array(Id).max(100),
  tree: z
    .strictObject({
      post: Id,
      more: z.array(Id).max(LIMIT),
      continuations: z.array(Id).max(LIMIT),
      seen: z.array(Id).max(LIMIT),
      continued: z.array(Id).max(LIMIT),
    })
    .optional(),
});
type State = z.infer<typeof State>;
type Row = Record<string, unknown>;
const row = (v: unknown): Row =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {};
export type RedditRead = (path: string, query: Record<string, unknown>) => Promise<unknown>;

/** One request per checkpoint. The only stored tree data are validated source IDs. */
export async function redditTreePage(read: RedditRead, subreddit: string, cursor: unknown) {
  const state: State =
    cursor == null ? { after: null, done: false, posts: [] } : State.parse(cursor);
  const posts: unknown[] = [];
  const comments: unknown[] = [];
  let unavailable = 0;
  if (!state.posts.length && !state.tree) {
    const body = row(
      await read(`/r/${subreddit}/new`, {
        limit: 100,
        raw_json: 1,
        ...(state.after ? { after: state.after } : {}),
      }),
    );
    const data = row(body.data);
    if (!Array.isArray(data.children) || data.children.length > 100)
      throw new Error('Invalid Reddit submission page');
    for (const item of data.children) {
      const d = row(row(item).data);
      const name = z
        .string()
        .regex(/^t3_[a-z0-9]{1,32}$/)
        .parse(d.name);
      if (typeof d.subreddit !== 'string' || d.subreddit.toLowerCase() !== subreddit.toLowerCase())
        throw new Error('Reddit submission belongs to another community');
      posts.push(item);
      state.posts.push(name.slice(3));
    }
    const after =
      data.after == null
        ? null
        : z
            .string()
            .regex(/^t3_[a-z0-9]{1,32}$/)
            .parse(data.after);
    if (after && after === state.after) throw new Error('Reddit submission cursor did not advance');
    state.after = after;
    state.done = after === null;
  } else {
    const tree = state.tree ?? {
      post: state.posts[0] as string,
      more: [],
      continuations: [],
      seen: [],
      continued: [],
    };
    let things: unknown[];
    let requested: string[] = [];
    if (tree.more.length) {
      requested = tree.more.splice(0, 100);
      const body = row(
        await read('/api/morechildren', {
          api_type: 'json',
          link_id: `t3_${tree.post}`,
          children: requested.join(','),
          raw_json: 1,
          limit_children: false,
        }),
      );
      const json = row(body.json);
      if (!Array.isArray(json.errors) || json.errors.length)
        throw new Error('Reddit refused omitted comment expansion');
      const selected = row(json.data).things;
      if (!Array.isArray(selected)) throw new Error('Invalid Reddit omitted comments');
      things = selected;
    } else {
      const continuation = tree.continuations.shift();
      if (continuation) tree.continued.push(continuation);
      const body = await read(`/comments/${tree.post}`, {
        limit: 100,
        raw_json: 1,
        sort: 'old',
        ...(continuation ? { comment: continuation } : {}),
      });
      if (!Array.isArray(body) || body.length !== 2) throw new Error('Invalid Reddit comment tree');
      const selected = row(row(body[1]).data).children;
      if (!Array.isArray(selected)) throw new Error('Invalid Reddit comments listing');
      things = selected;
    }
    const seen = new Set(tree.seen);
    const pending = [...things];
    const more = new Set(tree.more);
    const continuations = new Set(tree.continuations);
    const returned = new Set<string>();
    let visited = 0;
    while (pending.length) {
      if (++visited > LIMIT) throw new Error('Reddit tree exceeds the per-page safety bound');
      const item = row(pending.pop());
      const d = row(item.data);
      if (item.kind === 'more') {
        const ids = z.array(Id).max(LIMIT).parse(d.children);
        for (const id of ids) if (!seen.has(id) && !requested.includes(id)) more.add(id);
        if (!ids.length && typeof d.parent_id === 'string' && d.parent_id.startsWith('t1_')) {
          const parent = Id.parse(d.parent_id.slice(3));
          if (tree.continued.includes(parent)) unavailable++;
          else continuations.add(parent);
        }
        continue;
      }
      if (item.kind !== 't1') throw new Error('Unexpected Reddit comment kind');
      const name = Fullname.parse(d.name);
      if (
        !name.startsWith('t1_') ||
        d.link_id !== `t3_${tree.post}` ||
        typeof d.subreddit !== 'string' ||
        d.subreddit.toLowerCase() !== subreddit.toLowerCase()
      )
        throw new Error('Reddit comment belongs to another submission or community');
      Fullname.parse(d.parent_id);
      const id = name.slice(3);
      returned.add(id);
      if (!seen.has(id)) comments.push(item);
      seen.add(id);
      more.delete(id);
      if (d.replies !== '' && d.replies != null) {
        const children = row(row(d.replies).data).children;
        if (!Array.isArray(children)) throw new Error('Invalid Reddit nested replies');
        pending.push(...children);
      }
    }
    for (const id of requested) {
      if (!returned.has(id)) unavailable++;
      seen.add(id);
    }
    tree.seen = [...seen];
    tree.more = [...more];
    tree.continuations = [...continuations];
    if (
      tree.seen.length + tree.more.length + tree.continuations.length + tree.continued.length >
      LIMIT
    )
      throw new Error('Reddit thread exceeds the checkpoint safety bound');
    if (tree.more.length || tree.continuations.length) state.tree = tree;
    else {
      delete state.tree;
      state.posts.shift();
    }
  }
  return {
    posts,
    comments,
    unavailable,
    cursor: state.done && !state.posts.length && !state.tree ? null : State.parse(state),
  };
}
