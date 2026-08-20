/**
 * The validator and its dominance rule.
 *
 * The naive way to report "all errors" is to run every check everywhere and
 * collect whatever fails. That turns one mistake into many: a port written as
 * the string "8o80" against { type: integer, minimum: 1, maximum: 65535 }
 * fails the type check, and then fails both range checks too, because any
 * comparison between a string and a number is false. Three reports, one
 * mistake, and two of the three are noise that buries the real list.
 *
 * The rule used here instead: a check only runs when its premise is decided.
 * A range check's premise is "the value is a number"; if the type check
 * failed, the premise is undecidable and the range checks are skipped, not
 * failed. The same applies structurally: when an object is missing, or is not
 * an object at all, nothing inside it is checked, because every one of those
 * checks presupposes the container that is not there. This is implemented as
 * control flow (return early, do not descend) rather than post filtering,
 * because a filter would need to reconstruct the premise graph that the
 * walker gets for free.
 *
 * Checks whose premises are independently decided still all run. A number
 * with a fractional part that is also above the maximum gets both reports:
 * both are genuine, both are actionable, neither depends on the other.
 */

import type {
  ArraySchema,
  BooleanSchema,
  NullSchema,
  NumberSchema,
  ObjectSchema,
  OneOfSchema,
  Schema,
  StringSchema,
  ValidationResult,
  Violation,
} from './types.js';
import { assertSchema } from './schema-check.js';
import {
  canonical,
  describeSchema,
  describeValue,
  formatPath,
  isPlainObject,
  jsonTypeOf,
  quoteList,
  suggest,
  type JsonType,
  type PathSegment,
} from './text.js';

/**
 * Validates a whole config value against a schema in one pass and returns
 * every genuine mistake, pruned of cascade noise.
 *
 * Throws SchemaError when the schema itself is malformed; see checkSchema.
 */
export function validate(value: unknown, schema: Schema): ValidationResult {
  assertSchema(schema);
  const violations: Violation[] = [];
  if (value === undefined) {
    violations.push({
      path: '$',
      code: 'value.missing',
      message:
        'The value to validate is undefined, so there is no config to check. This usually means a file failed to load or a lookup missed; validate the loaded value, not the result of a failed read.',
    });
  } else {
    walk(value, schema, [], violations, []);
  }
  return { ok: violations.length === 0, violations };
}

/** Renders a result as a plain text report, one violation per block. */
export function formatReport(result: ValidationResult): string {
  if (result.ok) return 'No problems found.';
  const n = result.violations.length;
  const lines: string[] = [`${n} problem${n === 1 ? '' : 's'} found.`];
  for (const v of result.violations) {
    lines.push(v.variant === undefined ? v.path : `${v.path} (variant: ${v.variant})`);
    lines.push(`  ${v.message}`);
  }
  return lines.join('\n');
}

function walk(value: unknown, schema: Schema, path: PathSegment[], out: Violation[], ancestors: object[]): void {
  if ('oneOf' in schema) {
    walkOneOf(value, schema, path, out, ancestors);
    return;
  }
  switch (schema.type) {
    case 'string':
      walkString(value, schema, path, out);
      return;
    case 'number':
    case 'integer':
      walkNumber(value, schema, path, out);
      return;
    case 'boolean':
      walkBoolean(value, schema, path, out);
      return;
    case 'null':
      if (value !== null) out.push(typeMismatch(value, schema, path));
      return;
    case 'object':
      walkObject(value, schema, path, out, ancestors);
      return;
    case 'array':
      walkArray(value, schema, path, out, ancestors);
      return;
  }
}

/**
 * The single violation emitted when the type is wrong. Everything downstream
 * of the type is suppressed by the callers returning right after this, and
 * the message says so, because a reader used to noisy validators will
 * otherwise wonder where the other errors went.
 */
function typeMismatch(value: unknown, schema: Schema, path: PathSegment[]): Violation {
  const p = formatPath(path);
  let hint = '';
  const wantsNumber = 'type' in schema && (schema.type === 'number' || schema.type === 'integer');
  if (wantsNumber && typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    hint = ' The string parses cleanly as a number, so a loader probably quoted it; remove the quotes or convert the value before validating.';
  } else if ('type' in schema && schema.type === 'string' && typeof value === 'number') {
    hint = ' If this value is meant to be a string, quote it in the source file so the loader stops parsing it as a number.';
  }
  return {
    path: p,
    code: 'type.mismatch',
    message: `Expected ${describeSchema(schema)} at ${p} but found ${describeValue(value)}. The remaining rules for this location were not checked because they are undecidable until the type is right; fix the type and revalidate to see whether the value also satisfies them.${hint}`,
  };
}

function walkString(value: unknown, schema: StringSchema, path: PathSegment[], out: Violation[]): void {
  if (typeof value !== 'string') {
    out.push(typeMismatch(value, schema, path));
    return;
  }
  const p = formatPath(path);
  if (schema.const !== undefined) {
    if (value !== schema.const) {
      out.push({
        path: p,
        code: 'value.const',
        message: `Expected exactly the string ${JSON.stringify(schema.const)} at ${p} but found ${describeValue(value)}. This field is fixed by the schema, so any other value would be ignored or rejected downstream; set it to ${JSON.stringify(schema.const)}.`,
      });
    }
    return;
  }
  if (schema.enum !== undefined) {
    if (!schema.enum.includes(value)) {
      const guess = suggest(value, schema.enum);
      out.push({
        path: p,
        code: 'value.enum',
        message: `Expected one of ${quoteList(schema.enum)} at ${p} but found ${describeValue(value)}. Consumers of this field switch on the known set, so an unlisted value is silently ignored rather than honored.${guess === undefined ? '' : ` Did you mean ${JSON.stringify(guess)}?`} Use one of the listed values.`,
      });
    }
    return;
  }
  if (schema.minLength !== undefined && value.length < schema.minLength) {
    out.push({
      path: p,
      code: 'string.min_length',
      message: `The string at ${p} has ${value.length} character${value.length === 1 ? '' : 's'} but the schema requires at least ${schema.minLength}. Short values here are usually placeholders that were never filled in; provide the real value.`,
    });
  }
  if (schema.maxLength !== undefined && value.length > schema.maxLength) {
    out.push({
      path: p,
      code: 'string.max_length',
      message: `The string at ${p} has ${value.length} characters but the schema allows at most ${schema.maxLength}. Oversized values are truncated or rejected by whatever consumes this field; shorten the value.`,
    });
  }
  if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
    out.push({
      path: p,
      code: 'string.pattern',
      message: `The string at ${p} does not match the required pattern /${schema.pattern}/. Found ${describeValue(value)}. The pattern encodes the format downstream code parses, so a non matching value fails later in a less obvious place; rewrite the value to match.`,
    });
  }
}

function walkNumber(value: unknown, schema: NumberSchema, path: PathSegment[], out: Violation[]): void {
  if (typeof value !== 'number') {
    out.push(typeMismatch(value, schema, path));
    return;
  }
  const p = formatPath(path);
  if (Number.isNaN(value)) {
    // NaN compares false against every bound, so letting it reach the range
    // checks would report nothing at all and the config would pass. That is
    // the worst possible outcome, so NaN is its own hard stop.
    out.push({
      path: p,
      code: 'type.nan',
      message: `The value at ${p} is NaN. NaN compares false against every bound, so no range rule can meaningfully pass or fail, and most JSON encoders refuse to serialize it. Replace it with a real number.`,
    });
    return;
  }
  if (schema.type === 'integer' && !Number.isInteger(value)) {
    // The range checks below still run: "is a number" is decided, so bounds
    // are decidable even though integer-ness failed. A fractional value that
    // is also out of range has two genuine mistakes, not one.
    out.push({
      path: p,
      code: 'type.not_integer',
      message: `Expected a whole number at ${p} but found the number ${value}, which has a fractional part. Integer fields are usually counts, ports, or sizes where a fraction has no meaning; round or correct the value.`,
    });
  }
  if (schema.const !== undefined) {
    if (value !== schema.const) {
      out.push({
        path: p,
        code: 'value.const',
        message: `Expected exactly the number ${schema.const} at ${p} but found the number ${value}. This field is fixed by the schema, so any other value would be ignored or rejected downstream; set it to ${schema.const}.`,
      });
    }
    return;
  }
  if (schema.enum !== undefined) {
    if (!schema.enum.includes(value)) {
      out.push({
        path: p,
        code: 'value.enum',
        message: `Expected one of ${quoteList(schema.enum)} at ${p} but found the number ${value}. Consumers of this field switch on the known set, so an unlisted value is silently ignored rather than honored. Use one of the listed values.`,
      });
    }
    return;
  }
  if (schema.minimum !== undefined && value < schema.minimum) {
    out.push({
      path: p,
      code: 'number.minimum',
      message: `The number ${value} at ${p} is below the minimum of ${schema.minimum}. The bound exists because smaller values break an assumption somewhere downstream; use a value of at least ${schema.minimum}.`,
    });
  }
  if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) {
    out.push({
      path: p,
      code: 'number.exclusive_minimum',
      message: `The number ${value} at ${p} must be strictly greater than ${schema.exclusiveMinimum}. The bound is exclusive, so ${schema.exclusiveMinimum} itself is also rejected; use a larger value.`,
    });
  }
  if (schema.maximum !== undefined && value > schema.maximum) {
    out.push({
      path: p,
      code: 'number.maximum',
      message: `The number ${value} at ${p} is above the maximum of ${schema.maximum}. The bound exists because larger values break an assumption somewhere downstream; use a value of at most ${schema.maximum}.`,
    });
  }
  if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) {
    out.push({
      path: p,
      code: 'number.exclusive_maximum',
      message: `The number ${value} at ${p} must be strictly less than ${schema.exclusiveMaximum}. The bound is exclusive, so ${schema.exclusiveMaximum} itself is also rejected; use a smaller value.`,
    });
  }
  if (schema.multipleOf !== undefined) {
    // Direct modulo on floats misfires (0.3 % 0.1 is not 0), so compare the
    // quotient to its nearest integer with a tolerance instead.
    const quotient = value / schema.multipleOf;
    if (Math.abs(quotient - Math.round(quotient)) > 1e-9) {
      out.push({
        path: p,
        code: 'number.multiple_of',
        message: `The number ${value} at ${p} is not a multiple of ${schema.multipleOf}. The step size is part of the field's contract; use the nearest multiple.`,
      });
    }
  }
}

function walkBoolean(value: unknown, schema: BooleanSchema, path: PathSegment[], out: Violation[]): void {
  if (typeof value !== 'boolean') {
    out.push(typeMismatch(value, schema, path));
    return;
  }
  if (schema.const !== undefined && value !== schema.const) {
    const p = formatPath(path);
    out.push({
      path: p,
      code: 'value.const',
      message: `Expected exactly the boolean ${schema.const} at ${p} but found the boolean ${value}. This field is fixed by the schema; set it to ${schema.const}.`,
    });
  }
}

function walkObject(value: unknown, schema: ObjectSchema, path: PathSegment[], out: Violation[], ancestors: object[]): void {
  const p = formatPath(path);
  if (!isPlainObject(value)) {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      out.push({
        path: p,
        code: 'type.nonplain',
        message: `Expected a plain JSON object at ${p} but found ${describeValue(value)}. Class instances carry behavior and hidden state that a schema cannot see, so validating their enumerable keys would give a false sense of safety. Convert the value to plain data first, for example with structuredClone or by serializing and reparsing it.`,
      });
    } else {
      out.push(typeMismatch(value, schema, path));
    }
    return;
  }
  if (ancestors.includes(value)) {
    out.push({
      path: p,
      code: 'type.circular',
      message: `The object at ${p} is one of its own ancestors, so the value contains a reference cycle. JSON cannot represent cycles and validation would never terminate; break the cycle before validating.`,
    });
    return;
  }
  ancestors.push(value);

  const properties = schema.properties ?? {};
  const propertyNames = Object.keys(properties);
  for (const name of schema.required ?? []) {
    // undefined is treated as absent even when the key exists: JSON has no
    // undefined, so a present-but-undefined key is a JS artifact of the
    // loader, and downstream readers will see it as missing too.
    if (value[name] === undefined) {
      const declared = properties[name];
      const expected = declared === undefined ? '' : ` The schema expects it to be ${describeSchema(declared)}.`;
      out.push({
        path: p,
        code: 'object.required',
        message: `The required property ${JSON.stringify(name)} is missing from the object at ${p}. Nothing inside it was checked because there is nothing to check; add the property and revalidate.${expected}`,
      });
    }
  }

  for (const [key, child] of Object.entries(value)) {
    if (child === undefined) continue;
    const childSchema = properties[key];
    if (childSchema !== undefined) {
      path.push(key);
      walk(child, childSchema, path, out, ancestors);
      path.pop();
      continue;
    }
    const additional = schema.additionalProperties;
    if (additional === true) continue;
    if (additional !== undefined && additional !== false) {
      path.push(key);
      walk(child, additional, path, out, ancestors);
      path.pop();
      continue;
    }
    const guess = suggest(key, propertyNames);
    out.push({
      path: p,
      code: 'object.unknown_key',
      message: `The property ${JSON.stringify(key)} at ${p} is not part of the schema, and unknown keys are not allowed here. An unknown key is usually a typo, and the setting the author meant to configure silently keeps its default.${guess === undefined ? '' : ` Did you mean ${JSON.stringify(guess)}?`} Rename or remove it, or set additionalProperties if extra keys are intentional.`,
    });
  }

  ancestors.pop();
}

function walkArray(value: unknown, schema: ArraySchema, path: PathSegment[], out: Violation[], ancestors: object[]): void {
  const p = formatPath(path);
  if (!Array.isArray(value)) {
    out.push(typeMismatch(value, schema, path));
    return;
  }
  if (ancestors.includes(value)) {
    out.push({
      path: p,
      code: 'type.circular',
      message: `The array at ${p} is one of its own ancestors, so the value contains a reference cycle. JSON cannot represent cycles and validation would never terminate; break the cycle before validating.`,
    });
    return;
  }
  ancestors.push(value);

  // Length and uniqueness are decided by the array itself, independent of
  // whether individual items are valid, so a broken item does not suppress
  // them. Pruning is premise based, not one-error-per-location.
  if (schema.minItems !== undefined && value.length < schema.minItems) {
    out.push({
      path: p,
      code: 'array.min_items',
      message: `The array at ${p} has ${value.length} item${value.length === 1 ? '' : 's'} but the schema requires at least ${schema.minItems}. Too few entries usually means part of the config was deleted or never written; add the missing entries.`,
    });
  }
  if (schema.maxItems !== undefined && value.length > schema.maxItems) {
    out.push({
      path: p,
      code: 'array.max_items',
      message: `The array at ${p} has ${value.length} items but the schema allows at most ${schema.maxItems}. Extra entries beyond the limit would be ignored or rejected downstream; remove the surplus.`,
    });
  }
  if (schema.uniqueItems === true) {
    const firstIndexByShape = new Map<string, number>();
    const reported = new Set<string>();
    value.forEach((item, i) => {
      const shape = canonical(item);
      const first = firstIndexByShape.get(shape);
      if (first === undefined) {
        firstIndexByShape.set(shape, i);
      } else if (!reported.has(shape)) {
        // One report per duplicated value, not per duplicate occurrence:
        // an array with the same entry pasted fifty times is one mistake.
        reported.add(shape);
        out.push({
          path: p,
          code: 'array.unique_items',
          message: `The items at ${formatPath([...path, first])} and ${formatPath([...path, i])} are identical, but the schema requires every item to be unique. Duplicates here are usually copy paste leftovers; remove or edit one of them.`,
        });
      }
    });
  }
  if (schema.items !== undefined) {
    value.forEach((item, i) => {
      path.push(i);
      walk(item, schema.items as Schema, path, out, ancestors);
      path.pop();
    });
  }

  ancestors.pop();
}

/**
 * oneOf branch election.
 *
 * The naive treatment validates the value against every branch and dumps all
 * failures, so a three branch oneOf multiplies each real mistake by three and
 * pads the list with type mismatches from branches that were never intended.
 * Exactly one branch was intended; the job is to find it, then report only
 * its violations.
 *
 * With a discriminator the intended branch is read directly off the value.
 * Without one, the branch with minimal error distance is elected, where a
 * branch whose root type does not even match the value is ranked strictly
 * worse than any branch whose root type matches. If no single branch wins,
 * this library refuses to guess and says so, because surfacing the wrong
 * branch's errors sends the reader to fix rules that do not apply to their
 * value.
 */
function walkOneOf(value: unknown, schema: OneOfSchema, path: PathSegment[], out: Violation[], ancestors: object[]): void {
  if (schema.discriminator !== undefined) {
    walkDiscriminated(value, schema, schema.discriminator, path, out, ancestors);
    return;
  }
  const p = formatPath(path);
  const branches = schema.oneOf;
  const outcomes = branches.map((branch, index) => {
    const scratch: Violation[] = [];
    walk(value, branch, path, scratch, ancestors);
    return { index, violations: scratch, typeMatches: rootTypeMatches(value, branch) };
  });

  const passing = outcomes.filter((o) => o.violations.length === 0);
  if (passing.length === 1) return;
  if (passing.length > 1) {
    const names = passing.map((o) => o.index + 1);
    out.push({
      path: p,
      code: 'oneof.multiple_match',
      message: `The value at ${p} satisfies ${passing.length} of the ${branches.length} variants (variants ${names.join(' and ')}). A oneOf schema promises exactly one applicable variant, and accepting this value would be a guess about which rules govern it. Make the variants mutually exclusive, or add a discriminator property that names the intended variant.`,
    });
    return;
  }

  // Rank: branches whose root type matches the value first, then fewest
  // violations. A root type mismatch means the branch was almost certainly
  // not the intended one, regardless of how short its violation list is
  // (a wrong-type branch always has exactly one violation, which would
  // otherwise beat the intended branch every time it has two mistakes).
  let best: { tier: number; count: number } | undefined;
  for (const o of outcomes) {
    const tier = o.typeMatches ? 0 : 1;
    if (best === undefined || tier < best.tier || (tier === best.tier && o.violations.length < best.count)) {
      best = { tier, count: o.violations.length };
    }
  }
  const chosen = best;
  const candidates = outcomes.filter(
    (o) => chosen !== undefined && (o.typeMatches ? 0 : 1) === chosen.tier && o.violations.length === chosen.count,
  );
  const single = candidates.length === 1 ? candidates[0] : undefined;
  if (single !== undefined) {
    surfaceBranch(single.violations, `variant ${single.index + 1} of ${branches.length}`, out);
    return;
  }

  // Several branches are equally close. If they fail for identical reasons,
  // the report is the same whichever is elected, so surfacing one loses
  // nothing. The comparison includes the message, not just path and code,
  // because "required property x is missing" and "required property y is
  // missing" share both path and code while demanding different fixes. If
  // the reasons differ, election would be a guess, and the honest answer is
  // a single violation explaining that.
  const signatures = candidates.map((c) => JSON.stringify(c.violations.map((v) => [v.path, v.code, v.message])));
  const allIdentical = signatures.every((s) => s === signatures[0]);
  const first = candidates[0];
  if (first !== undefined && allIdentical) {
    const names = candidates.map((c) => c.index + 1);
    surfaceBranch(first.violations, `variants ${names.join(' and ')} of ${branches.length}`, out);
    return;
  }
  const summaries = candidates
    .map((c) => {
      const v = c.violations[0];
      return v === undefined ? '' : `variant ${c.index + 1} fails first at ${v.path} (${v.code})`;
    })
    .filter((s) => s !== '');
  out.push({
    path: p,
    code: 'oneof.no_single_closest',
    message: `The value at ${p} matches none of the ${branches.length} variants, and ${candidates.length} variants are equally close but fail for different reasons, so no single variant can be elected for reporting: ${summaries.join('; ')}. Reporting one of them would be a guess. Add a discriminator property to make the intended variant explicit, or change the value to clearly target one variant.`,
  });
}

function walkDiscriminated(
  value: unknown,
  schema: OneOfSchema,
  discriminator: string,
  path: PathSegment[],
  out: Violation[],
  ancestors: object[],
): void {
  const p = formatPath(path);
  if (!isPlainObject(value)) {
    out.push(typeMismatch(value, schema, path));
    return;
  }
  // Schema shape is guaranteed by assertSchema: every branch is an object
  // schema pinning properties[discriminator] to a distinct const string.
  const tags = schema.oneOf.map((branch) => {
    const objectBranch = branch as ObjectSchema;
    const tagSchema = objectBranch.properties?.[discriminator] as StringSchema;
    return tagSchema.const as string;
  });
  const tag = value[discriminator];
  if (tag === undefined) {
    out.push({
      path: p,
      code: 'oneof.discriminator_missing',
      message: `The object at ${p} is missing the ${JSON.stringify(discriminator)} property that selects which of the ${schema.oneOf.length} variants applies. Without it the intended variant cannot be determined, so none of the variant rules were checked. Add ${JSON.stringify(discriminator)} with one of ${quoteList(tags)}.`,
    });
    return;
  }
  const index = typeof tag === 'string' ? tags.indexOf(tag) : -1;
  if (index === -1) {
    const guess = typeof tag === 'string' ? suggest(tag, tags) : undefined;
    out.push({
      path: p,
      code: 'oneof.discriminator_unknown',
      message: `The ${JSON.stringify(discriminator)} property at ${p} is ${describeValue(tag)}, which selects none of the declared variants. Without a recognized selector the intended variant cannot be determined, so none of the variant rules were checked.${guess === undefined ? '' : ` Did you mean ${JSON.stringify(guess)}?`} Use one of ${quoteList(tags)}.`,
    });
    return;
  }
  const branch = schema.oneOf[index];
  if (branch === undefined) return;
  const scratch: Violation[] = [];
  walk(value, branch, path, scratch, ancestors);
  surfaceBranch(scratch, typeof tag === 'string' ? tag : String(tag), out);
}

function surfaceBranch(violations: Violation[], variant: string, out: Violation[]): void {
  for (const v of violations) {
    // Violations from a nested oneOf already carry their own, more specific
    // variant label; do not overwrite it with the outer one.
    out.push(v.variant === undefined ? { ...v, variant } : v);
  }
}

/**
 * The set of root JSON types a schema can accept, used to rank oneOf branches.
 * Nested oneOf unions its variants. integer maps to 'number' because the
 * ranking cares about the shape of the value, not its refinements.
 */
function rootTypeMatches(value: unknown, schema: Schema): boolean {
  return possibleRootTypes(schema).has(jsonTypeOf(value));
}

function possibleRootTypes(schema: Schema): Set<JsonType> {
  if ('oneOf' in schema) {
    const union = new Set<JsonType>();
    for (const branch of schema.oneOf) {
      for (const t of possibleRootTypes(branch)) union.add(t);
    }
    return union;
  }
  return new Set([schema.type === 'integer' ? 'number' : schema.type]);
}
