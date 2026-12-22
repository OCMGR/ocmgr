import { docsUrl } from '../lib/docs.js';
import { MenuItem, MoreMenu } from './primitives.js';
import { Tooltip } from './Tooltip.js';

export type MenuAction = {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  /** Why it is off, or what it does. A row with a reason stays reachable while it is off. */
  title?: string;
  docsHref?: string;
  /** A small label drawn above this item, to start a group. */
  heading?: string;
};

/** `MoreMenu` from a list of actions: the ⋯ of a destination, a link or a row in a table. */
export function ActionMenu({ name, items }: { name: string; items: readonly MenuAction[] }) {
  return (
    <MoreMenu label={`Actions for ${name}`}>
      {(close, panel) =>
        items.map((item) => {
          const row = (
            <MenuItem
              disabled={!!item.disabled && !item.title}
              unavailable={!!item.disabled}
              onClick={() => {
                close();
                item.onSelect();
              }}
            >
              {item.label}
            </MenuItem>
          );
          return (
            <div key={item.label} className="flex flex-col">
              {item.heading !== undefined && (
                <p className="px-3 pt-2 pb-1 text-fine text-muted">{item.heading}</p>
              )}
              {item.title ? (
                <Tooltip
                  content={item.title}
                  docsHref={item.docsHref ?? docsUrl('events/destinations', 'when-delivery-is-off')}
                  list={panel}
                >
                  {row}
                </Tooltip>
              ) : (
                row
              )}
            </div>
          );
        })
      }
    </MoreMenu>
  );
}
