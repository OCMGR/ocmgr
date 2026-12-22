/** Keep a JS string length cap without cutting a UTF-16 surrogate pair in two. */
export function textPrefix(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const last = value.charCodeAt(limit - 1);
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}
