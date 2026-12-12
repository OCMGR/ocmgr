import { html } from './browser-page.js';

const form = `<form class="form" method="post" action="/demo">
  <label for="demo-email">Email</label>
  <div class="emailBar">
    <input id="demo-email" name="email" type="email" autocomplete="email" required placeholder="you@yourcommunity.com">
    <button class="submit" type="submit">Send sign-in link <span aria-hidden="true">→</span></button>
  </div>
</form>`;

const signIn = `<div class="finePrint">
  <p>Already use Datum? <a href="/">Sign in →</a></p>
</div>`;

const confirmation = `<div class="sentPanel">
  <div class="sentDetails">
    <a class="reset" href="/demo">Use a different address</a>
  </div>
</div>`;

/** Match SignIn.tsx using the same stylesheet, with a native form and no client script. */
export function demoPage(
  state: 'form' | 'sent',
  { publicUrl, webUi }: { publicUrl: string; webUi?: boolean },
): string {
  const title = state === 'form' ? 'Open the live demo' : 'Check your email';
  const description =
    state === 'form'
      ? 'Explore the community with view-only access. You can also connect your agent.'
      : 'Follow the sign-in link to open the demo.';
  const head = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>`;
  const content = state === 'form' ? form : confirmation;

  // With --no-web the demo still works, but neither / nor /demo.css exists.
  if (!webUi)
    return `${head}</head><body><main>
      <h1>${title}</h1><p>${description}</p>${content}
    </main></body></html>`;

  return `${head}
  <link rel="stylesheet" href="/demo.css">
</head>
<body class="screen" data-brand="datum">
  <aside class="rail">
    <a class="wordmark" href="https://ocmgr.com/" aria-label="OCMGR home">
      <span aria-hidden="true">O</span><span aria-hidden="true">C</span><span aria-hidden="true">M</span><span aria-hidden="true">G</span><span aria-hidden="true">R</span>
    </a>
    <nav class="nav" aria-label="Site">
      <a class="homeLink" href="https://ocmgr.com/">← ocmgr.com</a>
      <a class="docsLink" href="https://ocmgr.com/docs">Docs ↗</a>
    </nav>
  </aside>
  <main class="main">
    <div class="centre">
      <div class="column">
        <header class="heading">
          <div class="datum" aria-hidden="true">
            <span>D</span><span>A</span><span>T</span><span>U</span><span>M</span>
          </div>
          <h1>${title}</h1>
          <p class="host">${html(new URL(publicUrl).host)}</p>
          <p>${description}</p>
        </header>
        ${content}
        ${state === 'form' ? signIn : ''}
      </div>
    </div>
    <footer class="footer">
      <span class="mark">OCMGR</span>
      <nav aria-label="Footer">
        <a href="https://ocmgr.com/docs">Docs ↗&#xFE0E;</a>
        <a href="https://ocmgr.com/privacy">Privacy</a>
        <a href="https://ocmgr.com/terms">Terms</a>
        <span>Apache-2.0</span>
      </nav>
    </footer>
  </main>
</body>
</html>`;
}
