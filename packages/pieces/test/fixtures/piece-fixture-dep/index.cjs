/**
 * A runtime dependency of the piece fixture, and nothing more.
 *
 * It exists to prove two things about a piece that carries dependencies
 * (ADR 0028 amendment): that `--ignore-scripts` reaches a
 * *dependency's* lifecycle script and not just the piece's, and that the licence
 * gate reads this package.json rather than the piece's manifest. Its `license`
 * is rewritten by the test for the refusal cases.
 */
module.exports = { marker: 'fixture-dep' };
