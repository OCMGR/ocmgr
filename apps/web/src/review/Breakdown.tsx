/**
 * "See how this score was calculated", in full.
 *
 * Everything the matcher recorded, in the order it decided things: the tier and
 * the rule, then the prior and each signal's log-odds contribution with the
 * values it compared, then every gate that moved the outcome away from what the
 * score alone implied, and last what each of the three decisions would write.
 *
 * Plain words and a bar for each signal's pull first; the signed log-odds,
 * rarity factors, gate codes and the matcher's own description of each write
 * sit under "Technical details" for the quantitative question.
 */
import type { ReviewItem } from '../api/client.js';
import { gateReasons, percent, signalNoun } from '../lib/language.js';
import { Overlay } from '../ui/Overlay.js';
import { cx } from '../ui/primitives.js';

/** Matcher arithmetic inside an evidence line: kept for Technical details, not the table. */
const TECHNICAL_LINE = /^(rarity|shared_url: rarity|[a-z_]+: rarity)\b|^[a-z_]+:.*\bp is \d/;
const TECHNICAL_FRAGMENT = /\s*\((?:jw|jaro|sim|d=)[^)]*\)/g;
const HAS_TECHNICAL_FRAGMENT = /\((?:jw|jaro|sim|d=)[^)]*\)/;

/** An evidence line as a person reads it: no Jaro–Winkler scores, no rarity factors. */
export function plainEvidence(lines: readonly string[]): string[] {
  return lines
    .filter((line) => !TECHNICAL_LINE.test(line))
    .map((line) => line.replace(TECHNICAL_FRAGMENT, ''))
    .map((line) => {
      // Masking can make two different addresses look identical; say so.
      const differ = /^emails? differ: (\S+) vs (\S+)$/.exec(line);
      return differ && differ[1] === differ[2]
        ? `${line} (the full addresses differ; Show addresses reveals them)`
        : line;
    });
}

/** Rule names in words: `verified_email` → "a verified email address". */
const RULE_WORDS: Record<string, string> = {
  same_account: 'one Slack account that two connections read',
  verified_email: 'a verified email address',
  commit_email: 'a commit email that matches a verified address',
  registration_email: 'a registration address on the same form, under the same name',
  self_verified: 'an account that verified the other one',
  xref: 'a profile link to the other account',
  sso: 'one sign-in identity',
};

export function Breakdown({ item, onClose }: { item: ReviewItem; onClose: () => void }) {
  const peak = Math.max(0.5, ...item.signals.map((s) => Math.abs(s.weight)));
  const gates = gateReasons(item);
  const arithmetic = item.signals.flatMap((signal) =>
    signal.evidence
      .filter((line) => TECHNICAL_LINE.test(line) || HAS_TECHNICAL_FRAGMENT.test(line))
      .map((line) => `${signalNoun(signal.signal)}: ${line}`),
  );
  /*
   * Plain words first, the matcher's notation behind a toggle. Log-odds, rarity
   * factors and gate codes answer an operator's quantitative question; the main
   * view explains why the pair needs review.
   */
  return (
    <Overlay title="How this score was calculated" onClose={onClose} width="max-w-[760px]" instant>
      <p className="text-nav text-muted">
        {item.tier === 'deterministic' ? (
          <>
            These accounts share{' '}
            <strong className="font-semibold text-ink">
              {RULE_WORDS[item.rule ?? ''] ?? item.rule}
            </strong>
            , which on its own says they are one person. The evidence below is what the pair looked
            like when it matched.
          </>
        ) : (
          <>
            Datum weighs the evidence below to reach {percent(item.score)}. Evidence that agrees
            raises the score and evidence that disagrees lowers it. Details that many people in your
            community share, such as a common name, count for less.
          </>
        )}
      </p>

      <div className="flex flex-col rounded-panel border border-rule">
        <div className="flex items-center gap-3 border-b border-rule px-4 py-2.5 text-fine text-muted">
          <span className="w-[132px] shrink-0">Evidence</span>
          <span className="w-[86px] shrink-0">Weight</span>
          <span className="w-[96px] shrink-0">Effect</span>
          <span className="grow">What was compared</span>
        </div>
        {item.signals.length === 0 && (
          <p className="px-4 py-3 text-cell text-muted">No evidence on this pair.</p>
        )}
        {item.signals.map((signal) => {
          const lines = plainEvidence(signal.evidence);
          return (
            <div
              key={`${signal.signal}:${signal.variant ?? ''}`}
              className="flex items-start gap-3 border-b border-rule px-4 py-3 last:border-b-0"
            >
              <span className="w-[132px] shrink-0 text-cell text-ink">
                {signalNoun(signal.signal)}
              </span>
              <span className="w-[86px] shrink-0">
                <span className="sr-only">
                  {signal.weight > 0 ? 'for' : 'against'}, {signal.weight.toFixed(2)}
                </span>
                <span aria-hidden="true" className="mt-1.5 block h-1 w-full rounded-[1px] bg-wash">
                  <span
                    className={cx(
                      'block h-1 rounded-[1px]',
                      signal.outcome === 'agree' ? 'bg-accent' : 'bg-faint',
                    )}
                    style={{ width: `${Math.min(100, (Math.abs(signal.weight) / peak) * 100)}%` }}
                  />
                </span>
              </span>
              <span className="w-[96px] shrink-0 text-cell text-muted">
                {signal.outcome === 'disagree'
                  ? 'against'
                  : signal.anchor
                    ? 'strong'
                    : signal.outcome === 'agree'
                      ? 'for'
                      : '—'}
              </span>
              <span className="flex grow flex-col gap-1 text-cell text-muted">
                {lines.length === 0 ? '—' : lines.map((e) => <span key={e}>{e}</span>)}
              </span>
            </div>
          );
        })}
      </div>

      {gates.length > 0 && (
        <section className="flex flex-col gap-2">
          <h3 className="text-base font-semibold text-ink">Why it did not merge on its own</h3>
          <ul className="flex list-none flex-col gap-2 p-0">
            {gates.map((gate) => (
              <li key={gate.raw} className="text-cell text-ink">
                {gate.clause.charAt(0).toUpperCase()}
                {gate.clause.slice(1)}.
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="flex flex-col gap-2">
        <h3 className="text-base font-semibold text-ink">What each decision does</h3>
        <dl className="m-0 flex flex-col gap-2 text-cell">
          {(
            [
              [
                'Yes, same person',
                'Joins the two into one person. Nothing is deleted, and you can undo it from the member page or History.',
              ],
              [
                'No',
                'Records that they are different people, so Datum never suggests this pair again. You can withdraw that later.',
              ],
              ['Skip', 'Sets the pair aside until its score rises by 10 points.'],
            ] as const
          ).map(([label, text]) => (
            <div key={label} className="flex gap-3">
              <dt className="w-lane shrink-0 text-muted">{label}</dt>
              <dd className="m-0 grow text-ink">{text}</dd>
            </div>
          ))}
        </dl>
      </section>

      <details className="flex flex-col gap-2 text-cell text-muted">
        <summary className="cursor-pointer text-base text-ink">Technical details</summary>
        <div className="mt-2 flex flex-col gap-3">
          <p className="m-0">
            Each signal adds its weight in log-odds; the sum becomes the score. Rarity scales a
            signal by how many accounts share the value.
          </p>
          <ul className="m-0 flex list-none flex-col gap-1 p-0 font-mono text-badge">
            {item.signals.map((signal) => (
              <li key={`${signal.signal}:${signal.variant ?? ''}`}>
                {signal.signal}
                {signal.variant !== undefined ? ` (${signal.variant})` : ''}:{' '}
                {signal.weight > 0 ? '+' : ''}
                {signal.weight.toFixed(2)}
              </li>
            ))}
            {arithmetic.map((line) => (
              <li key={line}>{line}</li>
            ))}
            {gates.map((gate) => (
              <li key={gate.raw}>{gate.raw}</li>
            ))}
            {item.guards.map((guard) => (
              <li key={guard}>blocked rule · {guard}</li>
            ))}
          </ul>
          <dl className="m-0 flex flex-col gap-1">
            {(
              [
                ['merge', item.actions.merge],
                ['not_same', item.actions.notSame],
                ['skip', item.actions.skip],
              ] as const
            ).map(([label, text]) => (
              <div key={label} className="flex gap-3">
                <dt className="w-lane shrink-0 font-mono text-badge">{label}</dt>
                <dd className="m-0 grow">{text}</dd>
              </div>
            ))}
          </dl>
        </div>
      </details>
    </Overlay>
  );
}
