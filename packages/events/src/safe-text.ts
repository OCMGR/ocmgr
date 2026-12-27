// Never copy arbitrary source fields. Even a name may contain an address or line injection.
export function safeText(value: string) {
  return (
    value
      // A control character inside a token would split an address in two and
      // leave its local part behind, so it is dropped there first (tabs and
      // line breaks are whitespace, and stay separators)…
      // biome-ignore lint/suspicious/noControlCharactersInRegex: remove control characters from untrusted names
      .replace(/(?<=\S)[\x00-\x08\x0e-\x1f\x7f-\x9f]+(?=\S)/g, '')
      // …then anything holding an at sign, including its fullwidth and small
      // lookalikes, goes whole (a match starts only where a token does, so a
      // long token without one is read once)…
      .replace(/(?<!\S)\S*[@\uFF20\uFE6B]\S*/g, '[address omitted]')
      // …and what is left of the control characters, C1 included (U+0080 to
      // U+009F, such as the CSI U+009B), becomes a space.
      // biome-ignore lint/suspicious/noControlCharactersInRegex: remove control characters from untrusted names
      .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
  );
}
