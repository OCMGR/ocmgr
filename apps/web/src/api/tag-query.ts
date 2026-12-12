/** Tag names may contain commas. Give each selected name its own query parameter. */
export function tagQuery(tags: Record<string, readonly string[] | undefined>) {
  return (query: Record<string, unknown>): string => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || key in tags) continue;
      for (const item of Array.isArray(value) ? value : [value]) params.append(key, String(item));
    }
    for (const [key, values] of Object.entries(tags))
      for (const value of values ?? []) params.append(key, value);
    return params.toString();
  };
}
