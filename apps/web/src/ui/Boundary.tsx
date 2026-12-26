/**
 * One screen failing should cost you that screen, not the tab.
 *
 * React unmounts the *whole* tree when a render throws and nothing catches it:
 * not the panel that threw, not the page — everything, down to a blank white
 * document with the message only in the console. For an app whose entire job is
 * displaying strings that arrived from Slack, GitHub and somebody's CSV, that
 * is one malformed profile value away at all times.
 *
 * So the boundary sits *inside* the frame, around the outlet: the sidebar, the
 * counts and the nav survive, and the reviewer can click away to another screen
 * rather than reloading and landing back on the same broken one. Remounting on
 * navigation is what `resetKey` is for — without it the boundary latches and
 * every subsequent route renders the error too.
 */
import { Link } from '@tanstack/react-router';
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { ApiError } from '../api/client.js';
import { usePageTitle } from '../lib/page-title.js';
import { Control } from './primitives.js';

interface Props {
  children: ReactNode;
  /** Changing this clears a caught error: the pathname, so a new route retries. */
  resetKey?: string;
}

interface State {
  failed: boolean;
}

export class Boundary extends Component<Props, State> {
  override state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  override componentDidUpdate(previous: Props): void {
    if (previous.resetKey !== this.props.resetKey && this.state.failed) {
      this.setState({ failed: false });
    }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    if (import.meta.env.DEV) console.error('screen failed to render', error, info.componentStack);
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return <ScreenFailure reset={() => this.setState({ failed: false })} />;
  }
}

/** Safe for route failures and for the outer boundary, before a session exists. */
export function ScreenFailure({ reset }: { reset: () => void }) {
  usePageTitle('We couldn’t load this screen');
  return (
    <div role="alert" className="flex grow flex-col items-center justify-center gap-4 px-8 py-16">
      <p className="max-w-[52ch] text-center text-nav text-ink">
        We couldn’t load this screen. Try again or reload the page.
      </p>
      <div className="flex items-center gap-2">
        <Control onClick={reset}>Try again</Control>
        <Control variant="ghost" onClick={() => globalThis.location?.reload()}>
          Reload
        </Control>
      </div>
    </div>
  );
}

/** An address no screen answers: a mistyped link, or one to a page that has gone. */
export function NoSuchScreen() {
  usePageTitle('Page not found');
  return (
    <div className="flex grow flex-col items-center justify-center gap-4 px-8 py-16">
      <p className="max-w-[52ch] text-center text-nav text-ink">
        There is no page at this address.
      </p>
      <Link to="/">
        <Control variant="solid">Go to Home</Control>
      </Link>
    </div>
  );
}

/**
 * What a screen shows when a request returns 401 or 403.
 *
 * An empty answer and a refused one look identical to a component checking
 * only `items.length`. Every screen that can say "there is nothing here" must
 * first check whether it was allowed to read the data.
 *
 * The shell requires a session, but it can expire between the shell's answer
 * and this screen's request, so the 401 state is still needed.
 */
export function Refused({ error }: { error: unknown }) {
  const forbidden = error instanceof ApiError && error.status === 403;
  return (
    <div className="flex grow flex-col items-center justify-center gap-4 px-8 py-16">
      <p className="max-w-[52ch] text-center text-nav text-ink">
        {forbidden
          ? 'You are not allowed to do that in this workspace.'
          : 'This session has ended, so nothing here has been read.'}
      </p>
      <p className="max-w-[52ch] text-center text-base text-muted">
        {forbidden
          ? 'Members can read the graph and decide the review queue; the rest is an owner’s. Ask an owner, or ask one to make you an owner in Settings → Members.'
          : 'Reload the page to sign in again. Nothing was changed and nothing is lost.'}
      </p>
      {import.meta.env.DEV && error instanceof Error && (
        <p className="max-w-[52ch] text-center font-mono text-fine text-muted">{error.message}</p>
      )}
      {forbidden ? (
        <Link to="/settings">
          <Control variant="solid">Go to Settings</Control>
        </Link>
      ) : (
        <Control variant="solid" onClick={() => globalThis.location?.reload()}>
          Reload
        </Control>
      )}
    </div>
  );
}

/** True when the fix is being allowed, or signing in again, rather than retrying. */
export function isAuthError(error: unknown): boolean {
  return error instanceof ApiError && error.isAuth;
}
