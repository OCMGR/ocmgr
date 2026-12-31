import { type Case, page } from '../../../../connectors/registry/test/awkward.js';
import { piece } from './piece.js';
export default {
  kind: 'piece:youtube',
  name: true,
  title: true,
  read({ rows, size }) {
    const videoId = 'aaaaaaaaaaa';
    const comments = rows.map((r) => ({
      id: `T${r.id}`,
      snippet: {
        videoId,
        totalReplyCount: 0,
        topLevelComment: {
          id: r.id,
          snippet: {
            authorDisplayName: r.name,
            authorChannelUrl: r.url,
            authorProfileImageUrl: r.url,
            authorChannelId: { value: `UC${r.author.padEnd(22, 'x')}` },
            textDisplay: r.text,
            publishedAt: r.time,
          },
        },
      },
    }));
    return piece('youtube', { uploads_playlist: 'UUaaaaaaaaaaaaaaaaaaaaaa' }, (url, q) => {
      const n = Number(q.pageToken ?? 1);
      return {
        status: 200,
        body:
          url === '/playlistItems'
            ? { items: [{ snippet: { title: rows[0]?.title, resourceId: { videoId } } }] }
            : {
                items: page(comments, size, n),
                ...(n * size < rows.length ? { nextPageToken: String(n + 1) } : {}),
              },
      };
    });
  },
} satisfies Case;
