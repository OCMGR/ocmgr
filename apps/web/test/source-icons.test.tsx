import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SourceGlyph } from '../src/screens/member/parts.js';
import { FilterChip, SourceChip } from '../src/ui/primitives.js';
import { resolveSourceIcon, SourceIcon, sourceIconFill } from '../src/ui/SourceIcon.js';
import { SOURCE_BRANDS } from '../src/ui/source-icons.js';
import manifest from '../src/ui/source-icons.manifest.json';

describe('source icons', () => {
  it('names every kind and renders either its vendored brand or its deliberate neutral glyph', () => {
    for (const [kind, mapping] of Object.entries(manifest.kinds)) {
      const icon = resolveSourceIcon(kind);
      expect(icon.name).toBe(mapping.name);
      expect(icon.fallback).toBe(mapping.fallback);
      expect(icon.path).toBeTruthy();
      const { unmount } = render(<SourceIcon kind={kind} />);
      const svg = screen.getByRole('img', { name: mapping.name });
      expect(svg.querySelector('path')).toHaveAttribute('d', icon.brand?.path ?? icon.path);
      unmount();
    }
  });

  it('uses the connection display name and keeps existing icon dimensions', () => {
    render(<SourceIcon kind="github" name="GitHub · OCMGR" size={28} />);
    const icon = screen.getByRole('img', { name: 'GitHub · OCMGR' });
    expect(icon).toHaveAttribute('width', '28');
    expect(icon).toHaveAttribute('height', '28');
    expect(icon).toHaveAttribute('focusable', 'false');
  });

  it('keeps member glyphs named and unknown and synthetic kinds unbranded', () => {
    render(<SourceGlyph source="slack" />);
    expect(screen.getByRole('img', { name: 'Slack' })).toHaveAttribute('width', '16');
    expect(resolveSourceIcon('fixture-future').fallback).toBe('fixture');
    for (const kind of ['unrecognised-provider', 'constructor', '__proto__']) {
      expect(resolveSourceIcon(kind)).toMatchObject({ name: kind, fallback: 'unknown' });
    }
  });

  it('retains theme ink for dark brands and monochrome contexts', () => {
    expect(sourceIconFill('181717', false)).toBe('currentColor');
    expect(sourceIconFill('0A0A0A', false)).toBe('currentColor');
    expect(sourceIconFill('FF7A59', true)).toBe('currentColor');
    expect(sourceIconFill('FF7A59', false)).toBe('#FF7A59');
  });

  it('announces a source only once when a chip already names it', () => {
    render(
      <SourceChip kind="github" as="button">
        GitHub
      </SourceChip>,
    );
    expect(screen.getByRole('button', { name: 'GitHub' })).toBeEnabled();
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('vendors only requested brands, with valid colour and path data', () => {
    const requested = Object.values(manifest.kinds).map((m) => m.slug);
    for (const [slug, icon] of Object.entries(SOURCE_BRANDS)) {
      expect(requested).toContain(slug);
      expect(icon.hex).toMatch(/^[0-9a-f]{6}$/i);
      expect(icon.path).toMatch(/^[Mm]/);
    }
  });

  it('snapshots account, proposed-account and filter chips', () => {
    const { asFragment } = render(
      <>
        <SourceChip kind="github">GitHub</SourceChip>
        <SourceChip kind="piece:hubspot" lead>
          HubSpot · 87% match
        </SourceChip>
        <FilterChip label="CSV import" sourceKind="csv" onRemove={() => {}} />
        <SourceChip lead>+2 to review</SourceChip>
      </>,
    );
    expect(asFragment()).toMatchSnapshot();
    expect(screen.getByRole('button', { name: 'Remove filter: CSV import' })).toBeEnabled();
  });
});
