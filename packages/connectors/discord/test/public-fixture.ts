export function publicFixture(fetcher: typeof fetch, guildId = '1'): typeof fetch {
  return async (input, init) => {
    const p = new URL(String(input)).pathname.replace('/api/v10', '');
    if (p === `/guilds/${guildId}`)
      return Response.json({
        id: guildId,
        name: 'Guild',
        roles: [{ id: guildId, permissions: '66560' }],
      });
    if (p === `/guilds/${guildId}/channels`)
      return Response.json(
        ['1', '2', '10', '20', '456'].map((id) => ({
          id,
          name: id,
          type: 0,
          permission_overwrites: [],
        })),
      );
    if (/^\/channels\/\d+$/.test(p))
      return Response.json({ id: p.split('/')[2], type: 11, parent_id: '10', guild_id: guildId });
    return fetcher(input, init);
  };
}
