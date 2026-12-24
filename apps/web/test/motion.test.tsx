/**
 * The motion rule, kept by test the way the colour rule is.
 *
 * theme.css's motion block names the few jobs motion has and one value for
 * each. The two things that erode are `transition: all` (which animates
 * layout by accident and makes a theme flip smear) and ad-hoc durations that
 * drift a few milliseconds apart per screen until nothing feels like one
 * product. Both are cheap to grep for and expensive to notice by eye.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Control, Menu, MenuItem } from '../src/ui/primitives.js';
import { LEAVE_MS } from '../src/ui/Toast.js';

const src = join(dirname(fileURLToPath(import.meta.url)), '../src');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.(tsx?|css)$/.test(entry.name) ? [path] : [];
  });
}

describe('the motion rule', () => {
  const theme = readFileSync(join(src, 'theme.css'), 'utf8');

  it('declares one value per job, and the reduced-motion overrides', () => {
    for (const token of [
      '--ease-out: cubic-bezier(0.2, 0, 0, 1)',
      '--motion-hover: 120ms',
      '--motion-press: 150ms',
      '--motion-exit: 150ms',
      '--motion-enter: 200ms',
      '--motion-swap: 300ms',
      '--press-scale: 0.96',
      '--swap-scale: 0.25',
    ])
      expect(theme, token).toContain(token);
    const reduced = theme.slice(theme.indexOf('prefers-reduced-motion'));
    expect(reduced).toContain('--press-scale: 1');
    expect(reduced).toContain('--enter-rise: 0px');
    expect(reduced).toContain('--popover-scale: 1');
  });

  it('never transitions everything, and never invents a duration', () => {
    for (const file of sources(src)) {
      // Comments may name the forbidden thing; code may not.
      const text = readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      const where = relative(src, file);
      expect(text, `${where} uses transition: all`).not.toMatch(/transition(-property)?:\s*all\b/);
      expect(text, `${where} uses Tailwind's transition-all`).not.toMatch(/\btransition-all\b/);
      // Screens take their durations from the tokens; only theme.css says ms.
      if (!where.endsWith('.css')) {
        expect(text, `${where} hardcodes a duration`).not.toMatch(
          /\bduration-(?:\d+|\[)|\bdelay-\d|\bease-(?:in\b|linear|\[)|transition(?:-duration)?:\s*[^;'"]*\d+ms/,
        );
        expect(text, `${where} invents a keyframe animation`).not.toMatch(
          /\banimate-(?!pulse\b|none\b)[a-z]/,
        );
      }
    }
    // The one duration a component must know is the toast's leave, pinned to the token.
    expect(LEAVE_MS).toBe(150);
    expect(theme).toContain(`--motion-exit: ${LEAVE_MS}ms`);
  });

  it('floats nothing without the float shadow, and scales popovers from their trigger', () => {
    for (const file of sources(src)) {
      const text = readFileSync(file, 'utf8');
      const where = relative(src, file);
      if (where.endsWith('.css')) continue;
      expect(text, `${where} uses a Tailwind shadow instead of --shadow-float`).not.toMatch(
        /\b(?:drop-)?shadow-(?:sm|md|lg|xl|2xl|none|\[)/,
      );
      // Every popover-enter surface is also floating, so it has one elevation:
      // the class string that names one must name the other, however it is built.
      for (const m of text.matchAll(/["'`]([^"'`\n]*\bpopover-enter\b[^"'`\n]*)["'`]/g))
        expect(m[1], `${where}: popover without float`).toContain('floating');
    }
  });

  /**
   * The opening tag of every `<button` and `<Link`/`<a` in a file, with its
   * attributes, so the press rule can be checked per control rather than per
   * class string.
   */
  function openingTags(text: string): string[] {
    const tags: string[] = [];
    for (const m of text.matchAll(/<(?:button|Link|a)\b/g)) {
      let depth = 0;
      let j = m.index;
      for (; j < text.length; j++) {
        const c = text[j];
        if (c === '{') depth++;
        else if (c === '}') depth--;
        else if (c === '>' && depth === 0) break;
      }
      tags.push(text.slice(m.index, j));
    }
    return tags;
  }

  it('presses every button-shaped control and no row', () => {
    let shapedControls = 0;
    for (const file of sources(src)) {
      if (!file.endsWith('.tsx')) continue;
      const where = relative(src, file);
      for (const tag of openingTags(readFileSync(file, 'utf8'))) {
        const shaped =
          /\brounded-(?:control|panel|chip)\b/.test(tag) &&
          /\b(?:border|bg-solid|bg-accent)\b/.test(tag);
        const row =
          /role="(?:option|menuitem|menuitemradio|row)"/.test(tag) ||
          /border-l-\[3px\]|\btext-left\b.*\btruncate\b|\btruncate\b.*\btext-left\b/.test(tag);
        const pressed = /\bpressable\b/.test(tag);
        // A card lifts on hover (`raised`) rather than pressing: one depth cue at a time.
        const card = /\braised\b/.test(tag);
        if (row) expect(pressed, `${where}: a row must not press:\n${tag}`).toBe(false);
        else if (shaped && !card) {
          shapedControls++;
          expect(pressed, `${where}: a button-shaped control must press:\n${tag}`).toBe(true);
        }
      }
    }
    expect(shapedControls).toBeGreaterThan(0);
  });

  it('opens nothing a key opens with an animation', () => {
    // The review queue is driven by keys; every dialog it opens is instant.
    for (const file of sources(join(src, 'review'))) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/<Overlay\s[^>]*>/g))
        expect(m[0], `${relative(src, file)}: a review dialog must open instantly`).toContain(
          'instant',
        );
    }
    const search = readFileSync(join(src, 'ui/Search.tsx'), 'utf8');
    expect(search).toMatch(/<Overlay\s[^>]*\binstant\b/);
    // And its decision toasts arrive at once.
    const review = readFileSync(join(src, 'review/Review.tsx'), 'utf8');
    expect(review).toContain('instant: true');
  });

  it('gives every Control the press unless it is static', () => {
    render(
      <>
        <Control>Press me</Control>
        <Control static>Hold still</Control>
      </>,
    );
    expect(screen.getByRole('button', { name: 'Press me' })).toHaveClass('pressable');
    expect(screen.getByRole('button', { name: 'Hold still' })).not.toHaveClass('pressable');
  });

  it('keeps the menu tick in the DOM so it can cross-fade, and turns the chevron', () => {
    render(
      <Menu label="Sort">
        {() => (
          <>
            <MenuItem selected onClick={() => {}}>
              Name
            </MenuItem>
            <MenuItem selected={false} onClick={() => {}}>
              Date
            </MenuItem>
          </>
        )}
      </Menu>,
    );
    const trigger = screen.getByRole('button', { name: 'Sort' });
    expect(trigger.querySelector('.disclosure')).not.toBeNull();
    fireEvent.click(trigger);
    const ticks = [...document.querySelectorAll('.icon-swap')];
    expect(ticks.map((t) => t.getAttribute('data-shown'))).toEqual(['true', 'false']);
    expect(document.querySelector('[role="menu"]')).toHaveClass('popover-enter', 'floating');
  });
});
