/**
 * Structural verification of the schema itself, run once before any value is
 * validated.
 *
 * Why this file exists at all: the dominance rule in validate.ts only works
 * if the schema is trustworthy. A keyword that was silently ignored (JSON
 * Schema's default for typos and misplaced keywords) would make the validator
 * report "ok" for values the author meant to reject, which is strictly worse
 * than a crash. So every node is checked for unknown keywords, keywords on
 * the wrong type, contradictory bounds, and oneOf discriminators that cannot
 * actually discriminate. Any problem throws SchemaError: a broken schema is a
 * bug in the calling program and must not be reported as a config mistake.
 */

import { SchemaError, type Schema } from './types.js';
import { isPlainObject, quoteList, suggest } from './text.js';

const KEYWORDS_BY_TYPE: Record<string, readonly string[]> = {
  string: ['type', 'minLength', 'maxLength', 'pattern', 'enum', 'const'],
  number: ['type', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'enum', 'const'],
  integer: ['type', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'enum', 'const'],
  boolean: ['type', 'const'],
  null: ['type'],
  object: ['type', 'properties', 'required', 'additionalProperties'],
  array: ['type', 'items', 'minItems', 'maxItems', 'uniqueItems'],
};

const ONEOF_KEYWORDS = ['oneOf', 'discriminator'] as const;

const VALID_TYPES = Object.keys(KEYWORDS_BY_TYPE);

const ALL_KEYWORDS = [...new Set([...Object.values(KEYWORDS_BY_TYPE).flat(), ...ONEOF_KEYWORDS])];

/** Constraint keywords that become redundant or contradictory next to enum or const. */
const VALUE_CONSTRAINTS = [
  'minLength',
  'maxLength',
  'pattern',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
];

/**
 * Returns every problem found in the schema, as full sentences that include a
 * schema path. Empty means the schema is usable. Exposed so callers can lint
 * schemas at startup without triggering a validation.
 */
export function checkSchema(schema: unknown): string[] {
  const problems: string[] = [];
  visit(schema, 'schema', problems, []);
  return problems;
}

/** Throws SchemaError when the schema is unusable; otherwise narrows the type. */
export function assertSchema(schema: unknown): asserts schema is Schema {
  const problems = checkSchema(schema);
  if (problems.length > 0) throw new SchemaError(problems);
}

function isNonNegativeInteger(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function visit(node: unknown, where: string, problems: string[], stack: object[]): void {
  if (!isPlainObject(node)) {
    problems.push(
      `${where} must be a plain object describing one schema node, but it is ${node === null ? 'null' : Array.isArray(node) ? 'an array' : `of type ${typeof node}`}. Wrap the intended constraints in an object such as { "type": "string" }.`,
    );
    return;
  }
  // A cycle would make validation nonterminating, and would also break oneOf
  // election, which needs a finite violation count per branch to compare.
  if (stack.includes(node)) {
    problems.push(
      `${where} is a schema node that already appears on the path from the root, so the schema contains a reference cycle. Schemas must be finite trees; inline the shared node as a copy instead of a self reference.`,
    );
    return;
  }
  stack.push(node);

  const hasType = 'type' in node;
  const hasOneOf = 'oneOf' in node;

  if (hasType && hasOneOf) {
    problems.push(
      `${where} declares both "type" and "oneOf". A node is either a single typed constraint or a choice between variants, and honoring both would require guessing which one governs. Split them into a oneOf whose variants carry the type.`,
    );
  } else if (!hasType && !hasOneOf) {
    problems.push(
      `${where} declares neither "type" nor "oneOf", so there is nothing to validate against and any value would have to be accepted on faith. Add a "type" keyword, or a "oneOf" list of variants.`,
    );
  } else if (hasOneOf) {
    visitOneOf(node, where, problems, stack);
  } else {
    visitTyped(node, where, problems, stack);
  }

  stack.pop();
}

function checkUnknownKeys(
  node: Record<string, unknown>,
  allowed: readonly string[],
  where: string,
  context: string,
  problems: string[],
): void {
  for (const key of Object.keys(node)) {
    if (allowed.includes(key)) continue;
    if (ALL_KEYWORDS.includes(key)) {
      const homes = VALID_TYPES.filter((t) => (KEYWORDS_BY_TYPE[t] ?? []).includes(key));
      const homeText = homes.length > 0 ? `schemas of type ${quoteList(homes)}` : 'oneOf nodes';
      problems.push(
        `${where} uses the keyword ${JSON.stringify(key)}, which does not apply to ${context}; it applies to ${homeText}. A misplaced keyword would otherwise be ignored and its constraint silently lost, so it is rejected instead. Move it to the node it belongs on, or delete it.`,
      );
    } else {
      const guess = suggest(key, ALL_KEYWORDS);
      problems.push(
        `${where} uses the unknown keyword ${JSON.stringify(key)}.${guess === undefined ? '' : ` Did you mean ${JSON.stringify(guess)}?`} Unknown keywords are rejected because silently ignoring them would turn a typo into a constraint that never runs.`,
      );
    }
  }
}

function visitOneOf(node: Record<string, unknown>, where: string, problems: string[], stack: object[]): void {
  checkUnknownKeys(node, ONEOF_KEYWORDS, where, 'a oneOf node', problems);

  const branches = node['oneOf'];
  if (!Array.isArray(branches) || branches.length === 0) {
    problems.push(
      `${where}.oneOf must be a non empty array of schema nodes, one per variant, but it is ${Array.isArray(branches) ? 'empty' : `of type ${typeof branches}`}. A oneOf with no variants can never be satisfied.`,
    );
    return;
  }
  branches.forEach((branch, i) => visit(branch, `${where}.oneOf[${i}]`, problems, stack));

  const disc = node['discriminator'];
  if (disc === undefined) return;
  if (typeof disc !== 'string' || disc.length === 0) {
    problems.push(
      `${where}.discriminator must be a non empty string naming the property that selects the variant, but it is ${typeof disc === 'string' ? 'empty' : `of type ${typeof disc}`}.`,
    );
    return;
  }
  // Each branch must pin the discriminator property to a distinct const
  // string. Without that guarantee, branch election by discriminator would be
  // a guess, which is exactly what this library exists to avoid.
  const seenTags = new Map<string, number>();
  branches.forEach((branch, i) => {
    const label = `${where}.oneOf[${i}]`;
    if (!isPlainObject(branch) || branch['type'] !== 'object') {
      problems.push(
        `${label} must be an object schema because ${where} declares the discriminator ${JSON.stringify(disc)}, and only objects can carry a discriminator property. Remove the discriminator or make every variant an object schema.`,
      );
      return;
    }
    const properties = branch['properties'];
    const tagSchema = isPlainObject(properties) ? properties[disc] : undefined;
    const tag =
      isPlainObject(tagSchema) && tagSchema['type'] === 'string' ? tagSchema['const'] : undefined;
    if (typeof tag !== 'string') {
      problems.push(
        `${label} does not pin the discriminator property ${JSON.stringify(disc)} to a constant string. Each variant must declare properties.${disc} as { "type": "string", "const": "<tag>" } so a value's variant can be read off instead of guessed.`,
      );
      return;
    }
    const previous = seenTags.get(tag);
    if (previous !== undefined) {
      problems.push(
        `${label} pins the discriminator ${JSON.stringify(disc)} to ${JSON.stringify(tag)}, but ${where}.oneOf[${previous}] already uses that tag. Two variants with the same tag cannot be told apart; give each variant a distinct const.`,
      );
    } else {
      seenTags.set(tag, i);
    }
  });
}

function visitTyped(node: Record<string, unknown>, where: string, problems: string[], stack: object[]): void {
  const type = node['type'];
  if (typeof type !== 'string' || !VALID_TYPES.includes(type)) {
    const guess = typeof type === 'string' ? suggest(type, VALID_TYPES) : undefined;
    problems.push(
      `${where}.type is ${JSON.stringify(type)}, which is not one of the supported types ${quoteList(VALID_TYPES)}.${guess === undefined ? '' : ` Did you mean ${JSON.stringify(guess)}?`}`,
    );
    return;
  }
  checkUnknownKeys(node, KEYWORDS_BY_TYPE[type] ?? [], where, `a schema of type ${JSON.stringify(type)}`, problems);

  const hasEnum = node['enum'] !== undefined;
  const hasConst = node['const'] !== undefined;
  if (hasEnum && hasConst) {
    problems.push(
      `${where} declares both "enum" and "const". They both fix the allowed values, and honoring both would require guessing which list wins. Keep one.`,
    );
  }
  // enum and const already enumerate every legal value, so an extra range or
  // pattern constraint is either redundant (all listed values satisfy it) or
  // contradictory (some do not, and the schema author's intent is unknowable).
  // Both cases are refused rather than resolved by guessing.
  if (hasEnum || hasConst) {
    const extras = VALUE_CONSTRAINTS.filter((k) => node[k] !== undefined);
    if (extras.length > 0) {
      problems.push(
        `${where} combines ${hasEnum ? '"enum"' : '"const"'} with ${quoteList(extras)}. The listed values already decide what is legal, so the extra constraint is redundant at best and contradictory at worst. Delete either the value list or the constraints.`,
      );
    }
  }

  if (type === 'string') visitString(node, where, problems);
  else if (type === 'number' || type === 'integer') visitNumeric(node, where, problems, type);
  else if (type === 'boolean') visitBoolean(node, where, problems);
  else if (type === 'object') visitObject(node, where, problems, stack);
  else if (type === 'array') visitArray(node, where, problems, stack);
}

function visitString(node: Record<string, unknown>, where: string, problems: string[]): void {
  for (const key of ['minLength', 'maxLength']) {
    const v = node[key];
    if (v !== undefined && !isNonNegativeInteger(v)) {
      problems.push(`${where}.${key} must be a non negative integer, but it is ${JSON.stringify(v)}.`);
    }
  }
  const min = node['minLength'];
  const max = node['maxLength'];
  if (isNonNegativeInteger(min) && isNonNegativeInteger(max) && min > max) {
    problems.push(
      `${where} requires minLength ${min} and maxLength ${max}, which no string can satisfy. One of the bounds is wrong; fix it, because a schema that rejects everything reports mistakes that are not the config author's fault.`,
    );
  }
  const pattern = node['pattern'];
  if (pattern !== undefined) {
    if (typeof pattern !== 'string') {
      problems.push(`${where}.pattern must be a string containing a regular expression source, but it is of type ${typeof pattern}.`);
    } else {
      try {
        new RegExp(pattern);
      } catch (error) {
        problems.push(
          `${where}.pattern is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  const enumValues = node['enum'];
  if (enumValues !== undefined) checkEnum(enumValues, where, problems, (v) => typeof v === 'string', 'a string');
  const constValue = node['const'];
  if (constValue !== undefined && typeof constValue !== 'string') {
    problems.push(`${where}.const must be a string to match type "string", but it is of type ${typeof constValue}.`);
  }
}

function visitNumeric(node: Record<string, unknown>, where: string, problems: string[], type: 'number' | 'integer'): void {
  for (const key of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum']) {
    const v = node[key];
    if (v !== undefined && !isFiniteNumber(v)) {
      problems.push(`${where}.${key} must be a finite number, but it is ${JSON.stringify(v) ?? String(v)}.`);
    }
  }
  // Declaring both an inclusive and an exclusive bound on the same side means
  // the author changed their mind mid edit; which one governs is unknowable.
  if (node['minimum'] !== undefined && node['exclusiveMinimum'] !== undefined) {
    problems.push(
      `${where} declares both "minimum" and "exclusiveMinimum". Only one lower bound can govern, and picking one would be a guess. Keep the bound you mean.`,
    );
  }
  if (node['maximum'] !== undefined && node['exclusiveMaximum'] !== undefined) {
    problems.push(
      `${where} declares both "maximum" and "exclusiveMaximum". Only one upper bound can govern, and picking one would be a guess. Keep the bound you mean.`,
    );
  }
  const min = node['minimum'];
  const max = node['maximum'];
  if (isFiniteNumber(min) && isFiniteNumber(max) && min > max) {
    problems.push(
      `${where} requires minimum ${min} and maximum ${max}, which no number can satisfy. One of the bounds is wrong; fix it, because a schema that rejects everything reports mistakes that are not the config author's fault.`,
    );
  }
  const multipleOf = node['multipleOf'];
  if (multipleOf !== undefined && (!isFiniteNumber(multipleOf) || multipleOf <= 0)) {
    problems.push(`${where}.multipleOf must be a finite number greater than zero, but it is ${JSON.stringify(multipleOf) ?? String(multipleOf)}.`);
  }
  const enumValues = node['enum'];
  if (enumValues !== undefined) {
    const check = type === 'integer' ? (v: unknown) => typeof v === 'number' && Number.isInteger(v) : (v: unknown) => typeof v === 'number' && Number.isFinite(v);
    checkEnum(enumValues, where, problems, check, type === 'integer' ? 'an integer' : 'a finite number');
  }
  const constValue = node['const'];
  if (constValue !== undefined) {
    if (typeof constValue !== 'number' || !Number.isFinite(constValue)) {
      problems.push(`${where}.const must be a finite number to match type ${JSON.stringify(type)}, but it is ${JSON.stringify(constValue) ?? String(constValue)}.`);
    } else if (type === 'integer' && !Number.isInteger(constValue)) {
      problems.push(`${where}.const is ${constValue}, which has a fractional part, so no value can be both this const and an integer.`);
    }
  }
}

function visitBoolean(node: Record<string, unknown>, where: string, problems: string[]): void {
  const constValue = node['const'];
  if (constValue !== undefined && typeof constValue !== 'boolean') {
    problems.push(`${where}.const must be a boolean to match type "boolean", but it is of type ${typeof constValue}.`);
  }
}

function visitObject(node: Record<string, unknown>, where: string, problems: string[], stack: object[]): void {
  const properties = node['properties'];
  if (properties !== undefined) {
    if (!isPlainObject(properties)) {
      problems.push(`${where}.properties must be a plain object mapping property names to schema nodes, but it is of type ${typeof properties}.`);
    } else {
      for (const [key, child] of Object.entries(properties)) {
        visit(child, `${where}.properties.${key}`, problems, stack);
      }
    }
  }
  const required = node['required'];
  if (required !== undefined) {
    if (!Array.isArray(required) || required.some((r) => typeof r !== 'string')) {
      problems.push(`${where}.required must be an array of property name strings.`);
    } else {
      const seen = new Set<string>();
      for (const name of required) {
        if (typeof name !== 'string') continue;
        if (seen.has(name)) {
          problems.push(`${where}.required lists ${JSON.stringify(name)} more than once. Duplicate entries are almost always a copy paste mistake; remove one.`);
        }
        seen.add(name);
      }
      // Unknown keys are violations when additionalProperties is absent or
      // false, so a required name outside properties makes the schema
      // unsatisfiable: presence is demanded and forbidden at once.
      const additional = node['additionalProperties'];
      const allowsUnknown = additional === true || isPlainObject(additional);
      if (!allowsUnknown) {
        const known = isPlainObject(properties) ? Object.keys(properties) : [];
        for (const name of seen) {
          if (!known.includes(name)) {
            const guess = suggest(name, known);
            problems.push(
              `${where}.required names ${JSON.stringify(name)}, but properties does not define it and additionalProperties does not allow unknown keys, so no object can ever satisfy this schema.${guess === undefined ? '' : ` Did you mean ${JSON.stringify(guess)}?`} Define the property or drop the requirement.`,
            );
          }
        }
      }
    }
  }
  const additional = node['additionalProperties'];
  if (additional !== undefined && typeof additional !== 'boolean') {
    visit(additional, `${where}.additionalProperties`, problems, stack);
  }
}

function visitArray(node: Record<string, unknown>, where: string, problems: string[], stack: object[]): void {
  const items = node['items'];
  if (items !== undefined) visit(items, `${where}.items`, problems, stack);
  for (const key of ['minItems', 'maxItems']) {
    const v = node[key];
    if (v !== undefined && !isNonNegativeInteger(v)) {
      problems.push(`${where}.${key} must be a non negative integer, but it is ${JSON.stringify(v)}.`);
    }
  }
  const min = node['minItems'];
  const max = node['maxItems'];
  if (isNonNegativeInteger(min) && isNonNegativeInteger(max) && min > max) {
    problems.push(
      `${where} requires minItems ${min} and maxItems ${max}, which no array can satisfy. One of the bounds is wrong; fix it.`,
    );
  }
  const unique = node['uniqueItems'];
  if (unique !== undefined && typeof unique !== 'boolean') {
    problems.push(`${where}.uniqueItems must be a boolean, but it is of type ${typeof unique}.`);
  }
}

function checkEnum(
  values: unknown,
  where: string,
  problems: string[],
  isValid: (v: unknown) => boolean,
  expected: string,
): void {
  if (!Array.isArray(values) || values.length === 0) {
    problems.push(`${where}.enum must be a non empty array of allowed values. An empty enum can never be satisfied.`);
    return;
  }
  values.forEach((v, i) => {
    if (!isValid(v)) {
      problems.push(
        `${where}.enum[${i}] is ${JSON.stringify(v) ?? String(v)}, which is not ${expected}, so it can never equal a value that already passed the type check. Fix the entry or the type.`,
      );
    }
  });
  const distinct = new Set(values.map((v) => JSON.stringify(v) ?? String(v)));
  if (distinct.size !== values.length) {
    problems.push(`${where}.enum contains duplicate entries. Duplicates do not change what is allowed and usually mean a value was meant to be different; deduplicate the list.`);
  }
}
