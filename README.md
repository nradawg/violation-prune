# violation-prune

Validate an entire config tree in one pass and report every genuine mistake exactly once.

```bash
npm install violation-prune
```

```ts
import { validate, formatReport } from 'violation-prune';

const result = validate(config, {
  type: 'object',
  required: ['host', 'port'],
  properties: {
    host: { type: 'string', minLength: 1 },
    port: { type: 'integer', minimum: 1, maximum: 65535 },
  },
});
if (!result.ok) console.error(formatReport(result));
```

Every violation carries a `path` ("$.server.port"), a stable `code` ("type.mismatch"), and a full sentence `message` that says what went wrong, why it matters, and what to do. Zero runtime dependencies.

## Collecting all errors naively turns one mistake into many

First-error-only validators are why engineers fix one field, rerun, fix the next field, rerun. The obvious cure is to collect everything. The obvious implementation of that is worse:

```
port: "8o80"        against  { type: integer, minimum: 1, maximum: 65535 }
```

Run every check and you get three errors for one typo: the type mismatch, plus "below minimum 1", plus "above maximum 65535", because any comparison between a string and a number is false and the naive pattern `!(value >= min)` converts that false into a failure. The same multiplication happens structurally. When `server` is a string instead of an object, a naive walker descends into it anyway and reports every nested rule as broken. When a `oneOf` has three variants, it reports every variant's internal failures, including type mismatches from variants that were never intended. A config with 4 real mistakes prints dozens of errors, the reader cannot tell signal from cascade, and they go back to fixing the first one and rerunning. That is first-error-only behavior with extra noise.

The naive version's test suite stays green the whole time, because it asserts `errors.length > 0`.

## The dominance rule

A check only runs when its premise is decided. A range check's premise is "the value is a number"; if the type check failed, the premise is undecidable, and the range checks are skipped rather than failed. Skipped is the crucial word: the value did not fail the minimum, it never reached it.

This is implemented as control flow, not post filtering. The walker returns early on a type mismatch and never descends into a container that is missing or mistyped, so the premise graph never has to be reconstructed from a flat error list. The type mismatch message says explicitly that the remaining rules were not checked and why, so a reader used to noisy validators is not left wondering where the other errors went.

The rule is premise dominance, not one-error-per-path. Checks with independently decided premises all still run:

- A number with a fractional part that is also above the maximum gets both reports. Integer-ness and range are independent facts about a value that is already known to be a number.
- An array with a broken item and too few items gets both reports. Length is decided by the array itself, not by its items.
- A string failing both a pattern and a minimum length gets both reports.

Suppressing any of those would swing to the opposite failure mode: hiding genuine mistakes to look tidy.

## oneOf without the flood

Exactly one variant of a `oneOf` was intended. The job is to find it, then report only its violations.

With a `discriminator`, the intended variant is read directly off the value. Each variant must pin the discriminator property to a distinct constant string (the schema checker enforces this), so election is a lookup, not a guess. A missing or unrecognized tag produces exactly one violation listing the legal tags, with a typo suggestion when one is close, and no variant internals leak out.

Without a discriminator, the value is validated against every variant in a scratch buffer. If exactly one variant passes, done. If several pass, that is a real ambiguity in the schema and it is reported as such, because accepting the value would be a guess about which rules govern it. If none pass, one variant is elected by minimal error distance: variants whose root type matches the value rank strictly ahead of variants whose root type does not (a wrong-type variant always fails with exactly one violation, which would otherwise beat the intended variant every time it has two mistakes), and among those, fewest violations wins. The elected variant's violations are surfaced, labeled with which variant they came from.

When two variants tie, the library refuses to guess. If the tied variants fail for byte-identical reasons, one report is surfaced, since it loses nothing. If they fail differently, you get a single violation explaining that no single closest variant exists and that the fix is a discriminator or a value that clearly targets one variant. Surfacing the wrong variant's errors would send the reader to satisfy rules that do not apply to their value, which is the cascade problem wearing a different hat.

## The schema is checked before the value

The dominance rule is only as good as the schema it trusts, so `validate` refuses to run against a malformed one. Unknown keywords are rejected with a typo suggestion, keywords on the wrong type are rejected with a pointer to where they belong, contradictory bounds (minimum above maximum, both inclusive and exclusive bounds on one side, enum plus range) are rejected, and discriminators that cannot discriminate are rejected. JSON Schema silently ignores all of these, which means a typo like `minLenght` turns a constraint off with no warning and the validator reports ok for values the author meant to reject.

Schema problems throw `SchemaError` instead of appearing in the result: a broken schema is a bug in the calling program, not a mistake in the config, and returning it would let the config appear valid. `checkSchema(schema)` runs the same checks standalone and returns the problem list, for linting schemas at startup.

Two more deliberate departures from JSON Schema defaults:

- Unknown object keys are violations unless `additionalProperties` says otherwise. A config validator exists to catch typos, and a typo in a key name is invisible under the permissive default. Unknown-key violations come with a did-you-mean suggestion when a defined property is close.
- `enum` and `const` cannot be combined with other constraints on the same node. The listed values already decide what is legal, so an extra pattern or range is redundant at best and contradictory at worst.

## API

- `validate(value, schema)` returns `{ ok, violations }`. Throws `SchemaError` if the schema is malformed.
- `checkSchema(schema)` returns a list of schema problems as strings, empty when the schema is usable.
- `formatReport(result)` renders a result as plain text, one block per violation.

Violation `code` values are stable API; assert on those, not on message text. Violations surfaced from inside a `oneOf` carry a `variant` field naming the elected variant.

## Known limitations

- The schema language is a subset: no `$ref`, no `allOf`/`anyOf`/`not`, no `patternProperties`, no tuple `items`, no `format`. Schemas must be finite trees; recursive schemas are rejected rather than supported.
- Undiscriminated election ranks by root type match and violation count. A count tie between variants that fail differently is reported as an ambiguity rather than resolved, by design; schemas with look-alike variants should use a discriminator.
- `multipleOf` uses a relative tolerance of 1e-9 to survive IEEE 754 (0.3 is accepted as a multiple of 0.1). Values engineered near that boundary can land on either side.
- Violation order follows walk order (schema `required` order, then value key order), which is deterministic but not sorted by severity or path.
- `undefined` is treated as absent, matching what JSON serialization would do, so a present-but-undefined key satisfies nothing and triggers `required`.

## Test

```bash
npm install
npm test   # 92 tests: dominance pruning, oneOf election, schema refusal, the naive flood reproduced and beaten
```

The suite includes the naive collect-everything validator, reimplemented in about fifty lines, run against the same broken config: it emits a flood including range failures for a port that is not even a number, while the pruned result is exactly one violation per genuine mistake.

## License

MIT
