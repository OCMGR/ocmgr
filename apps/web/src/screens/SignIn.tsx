/**
 * The one screen that renders without a session.
 *
 * Three things it deliberately does not do:
 *
 * 1. **It does not say whether the address has an account.** "Check your inbox"
 *    is the answer either way, because a form that says "no such user" is an
 *    account-enumeration oracle for anybody curious about who runs somebody's
 *    community. The server answers the same way; this only has to not undo it.
 * 2. **It does not draw a button for a method the instance has not
 *    configured.** `/auth/context` says which exist, so a self-hoster who never
 *    made a GitHub OAuth app never sees a button that leads to an error page
 *    about a client id.
 * 3. **It does not offer an API key.** A credential pasted into a text field
 *    on a shared laptop outlives every sign-out there is.
 */
import '@fontsource-variable/inter-tight';
import '@fontsource-variable/parkinsans';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import {
  AuthError,
  acceptInvitation,
  getInvitation,
  type PendingInvitation,
  sendMagicLink,
  socialSignIn,
  ssoLookupOptions,
  ssoSignInUrl,
} from '../api/auth.js';
import { passkeysSupported, signInWithPasskey } from '../api/passkeys.js';
import { SESSION_KEY, useSession } from '../api/session.js';
import { localCallback } from '../api/two-factor.js';
import { usePageTitle } from '../lib/page-title.js';
import { providerHref } from '../lib/redirect.js';
import { ssoProviderInfo } from '../lib/sso.js';
import { Control } from '../ui/primitives.js';
import styles from './SignIn.module.css';

/** The vendor marks, drawn rather than fetched: the CSP allows no third-party image. */
const GitHubMark = () => (
  <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="currentColor">
    <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.4 7.4 0 0 1 2-.27c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
  </svg>
);

const SlackMark = () => (
  <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="currentColor">
    <path d="M3.4 10.1a1.7 1.7 0 1 1-1.7-1.7h1.7v1.7Zm.9 0a1.7 1.7 0 0 1 3.4 0v4.2a1.7 1.7 0 0 1-3.4 0v-4.2ZM5.9 3.4a1.7 1.7 0 1 1 1.7-1.7v1.7H5.9Zm0 .9a1.7 1.7 0 0 1 0 3.4H1.7a1.7 1.7 0 0 1 0-3.4h4.2Zm6.7 1.7a1.7 1.7 0 1 1 1.7 1.7h-1.7V6Zm-.9 0a1.7 1.7 0 0 1-3.4 0V1.7a1.7 1.7 0 0 1 3.4 0V6Zm-1.7 6.6a1.7 1.7 0 1 1-1.7 1.7v-1.7h1.7Zm0-.9a1.7 1.7 0 0 1 0-3.4h4.3a1.7 1.7 0 0 1 0 3.4h-4.3Z" />
  </svg>
);

/**
 * `next` is where the sign-in lands, and it is a *path* on purpose.
 *
 * Better Auth validates `callbackURL` against `trustedOrigins`, so an absolute
 * one somewhere else is refused there. Both callers build the value by
 * appending to a fixed path they wrote themselves — the invitation id, or the
 * authorization query the OAuth endpoint sent the browser here with — so the
 * result always begins with a path this file chose, and there is no spelling of
 * the appended part that turns it into another origin.
 *
 * The OAuth caller (ADR 0009) does pass through a query string a visitor could
 * have written, and that is fine for a reason worth stating: the worst it can
 * do is send somebody to this instance's own authorization endpoint, which is
 * where they could have gone directly, and which shows them the consent page
 * before anything is granted.
 */
export function SignIn({ note, next = '/' }: { note?: string; next?: string } = {}) {
  const session = useSession();
  const client = useQueryClient();
  const [email, setEmail] = useState('');
  const domain = /^[^@\s]+@[^@\s]+\.[^@\s]+$/u.test(email.trim())
    ? (email.trim().split('@')[1]?.toLowerCase() ?? '')
    : '';
  const [readyDomain, setReadyDomain] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setReadyDomain(domain), 350);
    return () => clearTimeout(timer);
  }, [domain]);
  const lookupOptions = ssoLookupOptions(domain);
  const preview = useQuery({ ...lookupOptions, enabled: !!domain && domain === readyDomain });
  const previewProvider = preview.data?.sso ? preview.data : null;
  const previewName = previewProvider ? ssoProviderInfo(previewProvider).name : null;

  const continueLabel = previewName
    ? `Continue with ${previewName}`
    : preview.data?.sso === false
      ? 'Email me a link'
      : 'Continue';

  const [sso, setSso] = useState<{
    email: string;
    providerId: string;
    required: boolean;
    preset: string;
    displayName?: string | null;
  } | null>(null);
  const lookup = useMutation({
    mutationFn: (_address: string) => client.fetchQuery(lookupOptions),
    onSuccess: (result, address) => {
      if (result.sso)
        setSso({
          email: address,
          providerId: result.providerId,
          required: result.required,
          preset: result.preset,
          displayName: result.displayName ?? null,
        });
      else link.mutate(address);
    },
  });
  const idp = sso ? ssoProviderInfo(sso) : null;
  // Keep the confirmation visible while a resend is pending or fails.
  const [sentAddress, setSentAddress] = useState<string | null>(null);
  usePageTitle(sentAddress ? 'Check your inbox' : 'Sign in');
  const link = useMutation({
    mutationFn: (address: string) => sendMagicLink(address, next),
    onSuccess: (_data, address) => setSentAddress(address),
  });
  const social = useMutation({
    mutationFn: async (provider: 'github' | 'slack') => {
      const { url } = await socialSignIn(provider, next);
      // A full navigation, not a router push: the vendor's page is not ours.
      globalThis.location.assign(providerHref(url, provider));
    },
  });

  const passkey = useMutation({
    mutationFn: async () => {
      await signInWithPasskey();
      globalThis.location.assign(localCallback(next));
    },
  });
  // Passkeys belong to this cell's relying party; the central login page has none.
  const passkeyOffered = globalThis.location.hostname !== 'login.ocmgr.com';
  const methods = session.data?.methods;
  const anySocial = methods?.github === true || methods?.slack === true;
  /*
   * `signedIn: false` with no methods at all is an instance with no
   * `OCMGR_AUTH_SECRET`. Saying "sign in" there would be a form that
   * cannot work; saying what to run is the whole of the fix.
   */
  const signInDisabled =
    session.data !== undefined && methods !== undefined && methods.magicLink !== true;

  return (
    <div className={styles.screen} data-brand="datum">
      <aside className={styles.rail}>
        {/* biome-ignore lint/a11y/useAnchorContent: aria-label names the decorative tile wordmark. */}
        <a className={styles.wordmark} href="https://ocmgr.com/" aria-label="OCMGR home">
          <span aria-hidden="true">O</span>
          <span aria-hidden="true">C</span>
          <span aria-hidden="true">M</span>
          <span aria-hidden="true">G</span>
          <span aria-hidden="true">R</span>
        </a>
        <nav className={styles.nav} aria-label="Site">
          <a className={styles.homeLink} href="https://ocmgr.com/">
            ← ocmgr.com
          </a>
          <a className={styles.docsLink} href="https://ocmgr.com/docs">
            Docs ↗
          </a>
        </nav>
      </aside>
      <main className={styles.main}>
        <div className={styles.centre}>
          <div className={styles.column}>
            <header className={styles.heading}>
              <div className={styles.datum} aria-hidden="true">
                <span>D</span>
                <span>A</span>
                <span>T</span>
                <span>U</span>
                <span>M</span>
              </div>
              <h1>{sentAddress ? 'Check your inbox' : 'Sign in to Datum'}</h1>
              <p className={styles.host}>{window.location.host}</p>
              <p>
                {note ??
                  (sentAddress
                    ? 'If that address can sign in here, a link is on its way. Open it on this device to land in your workspace.'
                    : sso
                      ? `Continue with ${idp?.name} to open your workspace.`
                      : 'Enter your work email to find your sign-in method.')}
              </p>
            </header>

            {(anySocial || passkeyOffered) && !signInDisabled && !sentAddress && !sso && (
              <div className={styles.providers}>
                <div className={styles.providerButtons}>
                  {passkeyOffered && (
                    <button
                      type="button"
                      className={styles.textOnlyProvider}
                      disabled={passkey.isPending || !passkeysSupported()}
                      title={passkeysSupported() ? undefined : 'This browser cannot use passkeys.'}
                      onClick={() => passkey.mutate()}
                    >
                      Sign in with a passkey
                    </button>
                  )}
                  {methods?.github === true && (
                    <button
                      type="button"
                      disabled={social.isPending}
                      onClick={() => social.mutate('github')}
                    >
                      <span className={styles.providerIcon}>
                        <GitHubMark />
                      </span>{' '}
                      Continue with GitHub
                    </button>
                  )}
                  {methods?.slack === true && (
                    <button
                      type="button"
                      disabled={social.isPending}
                      onClick={() => social.mutate('slack')}
                    >
                      <span className={styles.providerIcon}>
                        <SlackMark />
                      </span>{' '}
                      Continue with Slack
                    </button>
                  )}
                </div>
                {social.isError && (
                  <p className={styles.error} role="alert">
                    {social.error instanceof AuthError
                      ? social.error.message
                      : 'That provider did not answer.'}
                  </p>
                )}
                {passkey.isError && (
                  <p className={styles.error} role="alert">
                    That passkey didn't work. Try again or use an email link.
                  </p>
                )}
                <div className={styles.divider}>
                  <span />
                  or with email
                  <span />
                </div>
              </div>
            )}

            {signInDisabled ? (
              <div className={`${styles.panel} ${styles.disabled}`}>
                <p>This instance has no sign-in configured.</p>
                <p>
                  Set <code>OCMGR_AUTH_SECRET</code> and <code>OCMGR_PUBLIC_URL</code> and restart —{' '}
                  <code>ocmgr doctor --init</code> writes the first. Until then it is reachable by
                  API key alone.
                </p>
              </div>
            ) : sentAddress ? (
              <div className={styles.sentPanel} role="status">
                <div className={styles.sentDetails}>
                  <p>Sent to {sentAddress}</p>
                  <button
                    type="button"
                    className={styles.reset}
                    disabled={link.isPending}
                    onClick={() => {
                      link.reset();
                      setSentAddress(null);
                      setSso(null);
                      lookup.reset();
                      setEmail('');
                    }}
                  >
                    Use a different address
                  </button>
                </div>
              </div>
            ) : sso && idp ? (
              <div className={styles.form}>
                <label htmlFor="datum-sso-email">Work email</label>
                <div className={`${styles.emailBar} ${styles.ssoEmailBar}`}>
                  <input id="datum-sso-email" type="email" readOnly value={sso.email} />
                  <button
                    type="button"
                    className={styles.reset}
                    onClick={() => {
                      setSso(null);
                      lookup.reset();
                      link.reset();
                    }}
                  >
                    Change
                  </button>
                </div>
                <div className={styles.panel}>
                  <span className={styles.ssoTile} aria-hidden="true">
                    {idp.tile}
                  </span>
                  <div className={styles.sentDetails}>
                    <p>
                      {sso.email.slice(sso.email.lastIndexOf('@') + 1)} signs in with {idp.name}
                    </p>
                    <p className={styles.ssoNote}>Your {idp.name} account decides who gets in.</p>
                  </div>
                </div>
                <a className={styles.provider} href={ssoSignInUrl(sso.providerId, next)}>
                  <span className={styles.providerIcon} aria-hidden="true">
                    {idp.tile}
                  </span>
                  <span className={styles.submitLabel} title={`Continue with ${idp.name}`}>
                    Continue with {idp.name}
                  </span>{' '}
                  →
                </a>
                <p className={styles.finePrint}>
                  {sso.required && <span>Owners can still use an email link. </span>}
                  <button
                    type="button"
                    disabled={link.isPending}
                    onClick={() => link.mutate(sso.email)}
                  >
                    {sso.required ? 'Email me a link' : 'Email me a link instead'}
                  </button>
                </p>
              </div>
            ) : (
              <form
                className={styles.form}
                onSubmit={(e) => {
                  e.preventDefault();
                  const address = email.trim();
                  if (address !== '' && !lookup.isPending && !link.isPending)
                    lookup.mutate(address);
                }}
              >
                <label htmlFor="datum-work-email">Work email</label>
                <div className={styles.emailBar}>
                  <input
                    id="datum-work-email"
                    type="email"
                    required
                    autoComplete="username webauthn"
                    value={email}
                    disabled={lookup.isPending || link.isPending}
                    onChange={(e) => {
                      setEmail(e.target.value);
                      lookup.reset();
                      link.reset();
                    }}
                    onBlur={() => setReadyDomain(domain)}
                    placeholder="you@yourcommunity.com"
                  />
                  <button
                    className={styles.submit}
                    type="submit"
                    disabled={lookup.isPending || link.isPending || email.trim() === ''}
                  >
                    {lookup.isPending || link.isPending ? (
                      lookup.isPending ? (
                        'Checking…'
                      ) : (
                        'Sending…'
                      )
                    ) : (
                      <>
                        <span className={styles.submitLabel} title={continueLabel}>
                          {continueLabel}
                        </span>{' '}
                        <span aria-hidden="true">→</span>
                      </>
                    )}
                  </button>
                </div>
              </form>
            )}
            {(lookup.isError || preview.isError) && (
              <p className={styles.error} role="alert">
                {(lookup.error ?? preview.error) instanceof AuthError
                  ? (lookup.error ?? preview.error)?.message
                  : 'Could not check sign-in. Try again.'}
              </p>
            )}
            {link.isError && (
              <p className={styles.error} role="alert">
                {link.error instanceof AuthError
                  ? link.error.message
                  : 'That did not go through. Try again.'}
              </p>
            )}

            <div className={styles.finePrint}>
              {sentAddress ? (
                <>
                  <p>The link works once and expires after 15 minutes.</p>
                  <p>
                    Nothing yet? Check spam, or{' '}
                    <button
                      type="button"
                      disabled={link.isPending}
                      onClick={() => {
                        if (link.variables) link.mutate(link.variables);
                      }}
                    >
                      {link.isPending ? 'Sending…' : 'send another link'}
                    </button>
                    .
                  </p>
                </>
              ) : (
                <p>
                  New to Datum? <a href="https://ocmgr.com/#waitlist">Join the waitlist ↗</a>
                </p>
              )}
            </div>
          </div>
        </div>
        <footer className={styles.footer}>
          <span className={styles.mark}>OCMGR</span>
          <nav aria-label="Footer">
            <a href="https://ocmgr.com/docs">Docs ↗&#xFE0E;</a>
            <a href="https://ocmgr.com/privacy">Privacy</a>
            <a href="https://ocmgr.com/terms">Terms</a>
            <span>Apache-2.0</span>
          </nav>
        </footer>
      </main>
    </div>
  );
}

/**
 * Signed in, and a member of nothing.
 *
 * A real state on a fresh install: somebody followed a link before anybody
 * invited them. It is not an error page — the person did everything right —
 * so it says who they are and what the two ways out are.
 */
export function NoWorkspace({ email }: { email: string }) {
  usePageTitle('No workspace');
  const session = useSession();
  return (
    <div className="flex min-h-screen w-full items-center justify-center bg-ground px-6 py-16">
      <div className="flex w-full max-w-[440px] flex-col gap-4">
        <h1 className="text-title font-semibold text-ink">You are signed in as {email}.</h1>
        <p className="text-base text-muted">
          This account does not belong to a workspace on this instance yet, so there is nothing to
          show you.
        </p>
        <ul className="flex list-disc flex-col gap-2 pl-5 text-base text-muted">
          <li>Ask an owner of the workspace to invite this address from Settings → Members.</li>
          <li>
            Or, if this instance is yours, run{' '}
            <code className="font-mono text-fine text-ink">
              ocmgr admin user create --email {email}
            </code>{' '}
            where it is deployed. That makes you an owner.
          </li>
        </ul>
        <Control className="w-max" onClick={() => void session.refetch()}>
          Check again
        </Control>
      </div>
    </div>
  );
}

/**
 * The other end of an invitation email.
 *
 * The mailer sends `<public url>/invitations/<id>`. This screen keeps the
 * invitation through sign-in so the recipient can accept it without landing
 * on `NoWorkspace` and being asked for another invitation. It renders the
 * three states the server can be in.
 *
 * 1. **Not signed in.** The invitation cannot even be *described* without a
 *    session — Better Auth answers `get-invitation` only to the address it was
 *    sent to, so that a guessed id does not name somebody's workspace and the
 *    colleague who sent it. The sign-in form goes here with a line saying which
 *    inbox to use.
 * 2. **Signed in as somebody else.** The commonest real mistake: the link was
 *    forwarded, or the browser is already somebody's. It is a refusal that
 *    names both addresses, because "you are not the recipient" without them is
 *    a puzzle.
 * 3. **Signed in as the recipient.** Accepting is a button rather than
 *    something the page does on arrival: an email client that prefetches links
 *    must not be able to join somebody to a workspace, and the person should
 *    see which workspace they are joining before they are in it.
 */
export function AcceptInvitation({ id }: { id: string }) {
  const session = useSession();
  const client = useQueryClient();
  const navigate = useNavigate();
  const signedIn = session.data?.signedIn === true;

  const invitation = useQuery<PendingInvitation>({
    queryKey: ['auth', 'invitation', id],
    queryFn: () => getInvitation(id),
    enabled: signedIn,
    retry: false,
  });

  const accept = useMutation({
    mutationFn: () => acceptInvitation(id),
    async onSuccess() {
      // Accepting makes the workspace active server-side, so the shell only has
      // to be told to ask again. Everything cached before this belonged to a
      // session that was a member of nothing.
      client.removeQueries({ predicate: (q) => q.queryKey[0] !== 'auth' });
      await client.refetchQueries({ queryKey: SESSION_KEY });
      await navigate({ to: '/' });
    },
  });

  usePageTitle(signedIn && !invitation.isPending ? 'Invitation' : null);

  if (session.isPending) return <div className="min-h-screen bg-ground" />;

  if (!signedIn) {
    return (
      <SignIn
        note="Sign in with the address the invitation was sent to, and you will land back here."
        next={`/invitations/${encodeURIComponent(id)}`}
      />
    );
  }

  const me = session.data?.user?.email ?? '';
  const failure = invitation.error;
  const wrongRecipient = failure instanceof AuthError && failure.status === 403;

  return (
    <div className="flex min-h-screen w-full items-center justify-center bg-ground px-6 py-16">
      <div className="flex w-full max-w-[440px] flex-col gap-4">
        {invitation.isPending ? (
          <p className="text-base text-muted">Looking up the invitation…</p>
        ) : failure !== null && failure !== undefined ? (
          <>
            <h1 className="text-title font-semibold text-ink">
              {wrongRecipient
                ? 'This invitation is for somebody else.'
                : 'This invitation is no longer open.'}
            </h1>
            <p className="text-base text-muted">
              {wrongRecipient
                ? `You are signed in as ${me}. Sign in with the address the invitation was sent to, or ask an owner to invite this one.`
                : 'It may have been accepted already, cancelled, or it may have expired. Ask an owner of the workspace to send another.'}
            </p>
          </>
        ) : (
          <>
            <h1 className="text-title font-semibold text-ink">
              Join {invitation.data?.organizationName}?
            </h1>
            <p className="text-base text-muted">
              {invitation.data?.inviterEmail} invited {me} as{' '}
              {invitation.data?.role === 'owner' ? 'an owner' : 'a member'}.{' '}
              {invitation.data?.role === 'owner'
                ? 'Owners manage members and API keys.'
                : 'Members can read and change the graph, but not the workspace’s credentials.'}
            </p>
            <Control
              variant="solid"
              className="w-max"
              disabled={accept.isPending}
              onClick={() => accept.mutate()}
            >
              {accept.isPending ? 'Joining…' : `Join ${invitation.data?.organizationName}`}
            </Control>
            {accept.isError && (
              <p className="text-fine text-ink" role="alert">
                {accept.error instanceof AuthError
                  ? accept.error.message
                  : 'That did not go through. Try again.'}
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
