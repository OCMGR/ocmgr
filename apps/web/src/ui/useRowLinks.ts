import { useCallback } from 'react';

const controls = 'a,button,input,select,textarea,label,summary,[role="button"],[contenteditable]';
/** What makes a cell a control's cell, when the control is all the cell holds. */
const formControls = 'input,select,textarea,button';
/**
 * Focus on one of these keeps its arrow keys: a button, a menu item, a text
 * box, a select, a link that is not the row's own. The row's selection
 * checkbox walks the rows: ticking rows and moving between them is one
 * gesture. It says so with `data-row-select`; any other checkbox in the
 * row — a toggle switch in an actions cell, say — keeps its keys.
 */
const keepsArrows = `${controls},[role="menuitem"]`;
const walksRows = '[data-row-link],input[type="checkbox"][data-row-select]';

/**
 * Whether everything a cell shows is a form control — the checkbox cell, an
 * actions cell of buttons — so a click in its padding was aimed at the
 * control. A cell that also holds text (a name beside a button) is still the
 * row's.
 */
function controlOnly(cell: Element): boolean {
  // The cell with the row's own link or button is the row's, whatever it holds.
  if (cell.querySelector('[data-row-link]')) return false;
  if (!cell.querySelector(formControls)) return false;
  const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.textContent?.trim() && !node.parentElement?.closest(controls)) return false;
  }
  return true;
}

/** True when the page's text selection is non-empty and touches this row. */
function selectingIn(row: Element): boolean {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.toString()) return false;
  for (let i = 0; i < selection.rangeCount; i++) {
    if (selection.getRangeAt(i).intersectsNode(row)) return true;
  }
  return false;
}

/**
 * Delegate to the row's real anchor, leaving controls and text selection alone.
 *
 * A row that opens its detail beside the list, without a new address, puts
 * `data-row-link` on a button instead of a link. Everything below holds for
 * both.
 *
 * A row opens something when it has a `[data-row-link]`; a click anywhere
 * else on it is replayed on that anchor, so ⌘-click and middle-click keep
 * meaning what they mean on a link. Three things are not a row click: a click
 * on (or inside) a control, a click in the padding of a cell that holds
 * nothing but controls (the checkbox's padding is aiming at the checkbox), and
 * the click that ends selecting text *in this row* — a selection elsewhere on
 * the page says nothing about this click. A cell holding a name *and* a button
 * still opens the row from its name.
 *
 * ↑/↓ and Home/End walk the rows' anchors from the anchor itself, the row's
 * selection checkbox (`input[data-row-select]`) or a non-interactive cell.
 * A focused button, select, text box or other link keeps its keys: the
 * Sources actions menu's Verify and Pause are
 * not a way out of the menu.
 */
export function useRowLinks() {
  return useCallback((body: HTMLElement | null) => {
    if (!body) return;
    const click = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || event.defaultPrevented) return;
      if (event.button !== 0 || event.target.closest(controls)) return;
      const row = event.target.closest('tr');
      if (!row || !body.contains(row)) return;
      const cell = event.target.closest('td,th');
      if (cell && controlOnly(cell)) return;
      if (selectingIn(row)) return;
      const link = row.querySelector<HTMLElement>('[data-row-link]');
      if (!link) return;
      link.dispatchEvent(
        new MouseEvent('click', {
          bubbles: true,
          cancelable: true,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          shiftKey: event.shiftKey,
          altKey: event.altKey,
        }),
      );
    };
    const keydown = (event: KeyboardEvent) => {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      if (!(event.target instanceof Element)) return;
      if (!event.target.matches(walksRows) && event.target.closest(keepsArrows)) return;
      const row = event.target.closest('tr');
      if (!row || !body.contains(row)) return;
      const links = [...body.querySelectorAll<HTMLElement>('[data-row-link]')];
      const at = links.findIndex((link) => row.contains(link));
      if (at === -1) return;
      const next =
        event.key === 'ArrowDown'
          ? Math.min(links.length - 1, at + 1)
          : event.key === 'ArrowUp'
            ? Math.max(0, at - 1)
            : event.key === 'Home'
              ? 0
              : links.length - 1;
      event.preventDefault();
      links[next]?.focus();
    };
    body.addEventListener('click', click);
    body.addEventListener('keydown', keydown);
    return () => {
      body.removeEventListener('click', click);
      body.removeEventListener('keydown', keydown);
    };
  }, []);
}
