/** Anything with an address in it, wherever in the string it sits. */
export function looksLikeEmail(value: string): boolean {
  // Match a broad address shape, but consume each non-address token
  // once rather than retrying `token+@` at every character of a source label.
  const local = /[^\s@]+/g;
  // IDNA accepts these three Unicode domain separators alongside an ASCII dot.
  const domain = /[^\s@]+[.\u3002\uff0e\uff61][^\s@]+/y;
  for (let token = local.exec(value); token !== null; token = local.exec(value)) {
    const at = local.lastIndex;
    if (value[at] !== '@') continue;
    domain.lastIndex = at + 1;
    if (domain.test(value)) return true;
  }
  return false;
}
