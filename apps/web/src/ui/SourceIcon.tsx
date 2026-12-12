import { SOURCE_BRANDS } from './source-icons.js';
import manifest from './source-icons.manifest.json';

// These are OCMGR's neutral glyphs, not approximations of vendor logos.
const GLYPHS = {
  community: 'M4 4h16v12H9l-5 4V4Z M8 8h8M8 12h5',
  code: 'm8 6-6 6 6 6m8-12 6 6-6 6M14 3l-4 18',
  database: 'M20 6c0 2-16 2-16 0s16-2 16 0v12c0 2-16 2-16 0V6m0 6c0 2 16 2 16 0',
  file: 'M5 2h9l5 5v15H5V2Zm9 0v6h5M8 12h8M8 16h8',
  webhook: 'm10 8 3-3a4 4 0 0 1 6 6l-3 3M14 16l-3 3a4 4 0 0 1-6-6l3-3m1 5 6-6',
  enrichment: 'm12 2 3 7 7 3-7 3-3 7-3-7-7-3 7-3 3-7Z',
  migration: 'M3 4h10v5M3 4v16h10v-5m-4-3h12m-4-4 4 4-4 4',
  fixture: 'M8 2h8M10 2v7L4 19v3h16v-3L14 9V2M7 16h10',
  unknown: 'M4 4h6v6H4V4Zm10 0h6v6h-6V4ZM4 14h6v6H4v-6Zm10 0h6v6h-6v-6Z',
} as const;

type Mapping = { name: string; slug: string | null; fallback: string; reason: string };
const kinds: Readonly<Record<string, Mapping>> = manifest.kinds;

export function resolveSourceIcon(kind: string) {
  const mapping = Object.hasOwn(kinds, kind) ? kinds[kind] : undefined;
  const brand = mapping?.slug ? SOURCE_BRANDS[mapping.slug] : undefined;
  const fallback = mapping?.fallback ?? (kind.startsWith('fixture-') ? 'fixture' : 'unknown');
  return {
    name: mapping?.name ?? kind,
    brand,
    fallback,
    path: GLYPHS[fallback as keyof typeof GLYPHS] ?? GLYPHS.unknown,
  };
}

/** Dark brand inks follow the theme in both modes, including GitHub and DEV. */
export function sourceIconFill(hex: string, monochrome: boolean): string {
  const channels = hex.match(/.{2}/g)?.map((c) => Number.parseInt(c, 16)) ?? [];
  return monochrome || Math.max(...channels) < 100 ? 'currentColor' : `#${hex}`;
}

/** Inline, named SVG. Callers supply the connection's display name when available. */
export function SourceIcon({
  kind,
  name,
  size = 16,
  monochrome = true,
  decorative = false,
}: {
  kind: string;
  name?: string;
  size?: number;
  monochrome?: boolean;
  /** Adjacent text already supplies the control's accessible name. */
  decorative?: boolean;
}) {
  const icon = resolveSourceIcon(kind);
  const label = name ?? icon.name;
  return (
    <svg
      role="img"
      aria-label={label}
      aria-hidden={decorative || undefined}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      className="inline-block shrink-0 align-middle"
      focusable="false"
      fill={icon.brand ? sourceIconFill(icon.brand.hex, monochrome) : 'none'}
      stroke={icon.brand ? undefined : 'currentColor'}
      strokeWidth={icon.brand ? undefined : 1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={icon.brand?.path ?? icon.path} />
    </svg>
  );
}
