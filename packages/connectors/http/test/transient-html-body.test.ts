import { expect, it } from 'vitest';
import { transientHtmlBody, transientMaybeHtmlBody } from '../src/transient-html-body.js';

it('counts visible words rather than HTML attributes toward the tone minimum', () => {
  const body = transientHtmlBody('<p class="a long presentation class">ok</p>').body;
  expect(body).toBe('ok');
  expect((body ?? '').length < 20).toBe(true);
});

it('decodes entities, preserves code text, and separates block elements', () => {
  expect(
    transientHtmlBody('<p>Thanks&nbsp;&amp; welcome!</p><pre>&lt;T&gt; &#x1f44d;</pre>'),
  ).toEqual({ body: 'Thanks & welcome! <T> 👍' });
  expect(transientHtmlBody('<p>un<strong>help</strong>ful<br>reply</p>')).toEqual({
    body: 'unhelpful reply',
  });
});

it('does not let long markup consume the 4000-character message budget', () => {
  const text = 'Helpful answer '.repeat(400);
  const html = `<div data-reference="${'x'.repeat(6000)}">${text}</div>`;
  expect(transientHtmlBody(html)).toEqual({ body: text.trim().slice(0, 4000) });
});

it('omits comments, scripts, styles and templates from the provider text', () => {
  expect(
    transientHtmlBody(
      '<!-- private --><script>script words</script><style>style words</style><template>hidden</template><p>Thank you</p>',
    ),
  ).toEqual({ body: 'Thank you' });
  expect(transientHtmlBody('<p>&nbsp;</p>')).toEqual({});
});

it('parses a maybe-HTML field only when it looks like markup', () => {
  expect(transientMaybeHtmlBody('We will cover <generics> and <T> bounds today')).toEqual({
    body: 'We will cover <generics> and <T> bounds today',
  });
  expect(transientMaybeHtmlBody('<p>Thanks&nbsp;&amp; welcome!</p>')).toEqual({
    body: 'Thanks & welcome!',
  });
  expect(transientMaybeHtmlBody('Fish &amp; chips after')).toEqual({ body: 'Fish & chips after' });
  expect(transientMaybeHtmlBody('Line one<br/>line two')).toEqual({ body: 'Line one line two' });
  expect(transientMaybeHtmlBody(undefined)).toEqual({});
});

it('parses script, style and comment markup however few text tags it uses', () => {
  expect(transientMaybeHtmlBody('Great meetup<script>alert("private words")</script>')).toEqual({
    body: 'Great meetup',
  });
  expect(transientMaybeHtmlBody('<style>.x{color:red}</style>See you there, everyone')).toEqual({
    body: 'See you there, everyone',
  });
  expect(transientMaybeHtmlBody('Doors at six <!-- internal: venue owes us -->')).toEqual({
    body: 'Doors at six',
  });
  expect(transientMaybeHtmlBody('Doors at six <!-- never closed')).toEqual({
    body: 'Doors at six',
  });
  expect(transientMaybeHtmlBody('<center><font size="2">Bring a laptop</font></center>')).toEqual({
    body: 'Bring a laptop',
  });
  expect(transientMaybeHtmlBody('<q>Quoted</q> and <ins>inserted</ins>')).toEqual({
    body: 'Quoted and inserted',
  });
});

it('keeps a literal <word> that is not a tag, even beside markup that is', () => {
  expect(transientMaybeHtmlBody('Bring your <laptop> and a <Charger/> please')).toEqual({
    body: 'Bring your <laptop> and a <Charger/> please',
  });
  expect(
    transientMaybeHtmlBody('<p>We will cover <generics> and <T> bounds</p><script>x()</script>'),
  ).toEqual({ body: 'We will cover <generics> and <T> bounds' });
  expect(transientMaybeHtmlBody('if a < b and c > d then')).toEqual({
    body: 'if a < b and c > d then',
  });
});

it('never keeps a custom element or a valued attribute as a literal word', () => {
  // A Circle rich-text body: the attachment's signed id, URL and filename are
  // attributes, and attributes never become tone text.
  expect(
    transientMaybeHtmlBody(
      '<div>Minutes attached</div><action-text-attachment sgid="SIGNED" url="https://files.example/private.png" filename="payroll.pdf"></action-text-attachment>',
    ),
  ).toEqual({ body: 'Minutes attached' });
  expect(transientMaybeHtmlBody('<foo title="hidden words">shown</foo>')).toEqual({
    body: 'shown',
  });
  expect(transientMaybeHtmlBody('<my-widget>inside</my-widget> after')).toEqual({
    body: 'inside after',
  });
  // A bare word with bare attributes is still text somebody typed.
  expect(transientMaybeHtmlBody('Use <T extends Foo> here <b>now</b>')).toEqual({
    body: 'Use <T extends Foo> here now',
  });
});
