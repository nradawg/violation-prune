/**
 * Public types for violation-prune.
 *
 * The schema language is a deliberately small subset of JSON Schema. Every
 * keyword that is accepted is also enforced, and every keyword that is not
 * accepted is rejected at schema check time. JSON Schema's rule of silently
 * ignoring unknown keywords is the root cause of a whole class of validator
 * bugs (a typo like "minLenght" turns a constraint off with no warning), so
 * this library refuses unknown keywords instead of guessing what they meant.
 */

/**
 * Machine readable identity of a violation. These are stable API: assert on
 * codes in tests and tooling, never on message text, which is written for
 * humans and may be reworded.
 */
export type ViolationCode =
  | 'value.missing'
  | 'type.mismatch'
  | 'type.not_integer'
  | 'type.nan'
  | 'type.circular'
  | 'type.nonplain'
  | 'string.min_length'
  | 'string.max_length'
  | 'string.pattern'
  | 'number.minimum'
  | 'number.maximum'
  | 'number.exclusive_minimum'
  | 'number.exclusive_maximum'
  | 'number.multiple_of'
  | 'value.enum'
  | 'value.const'
  | 'object.required'
  | 'object.unknown_key'
  | 'array.min_items'
  | 'array.max_items'
  | 'array.unique_items'
  | 'oneof.discriminator_missing'
  | 'oneof.discriminator_unknown'
  | 'oneof.multiple_match'
  | 'oneof.no_single_closest';

/** One genuine mistake in the validated value. */
export interface Violation {
  /** Where the mistake is, as a JSONPath style string such as "$.server.port". */
  path: string;
  /** Stable machine readable code identifying the kind of mistake. */
  code: ViolationCode;
  /** Full sentence description: what went wrong, why it matters, what to do. */
  message: string;
  /**
   * Present only when the violation was surfaced from inside an elected oneOf
   * branch. Holds the discriminator value when one exists, otherwise a label
   * like "variant 2 of 3", so the reader knows which variant's rules produced
   * the message.
   */
  variant?: string;
}

export interface ValidationResult {
  /** True when the value satisfies the schema completely. */
  ok: boolean;
  /** Every genuine mistake, pruned of cascade noise. Empty when ok. */
  violations: Violation[];
}

/** Constraints for string values. enum and const are mutually exclusive with the other keywords; see checkSchema. */
export interface StringSchema {
  type: 'string';
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  enum?: readonly string[];
  const?: string;
}

/** Constraints for numeric values. type 'integer' additionally requires a whole number. */
export interface NumberSchema {
  type: 'number' | 'integer';
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  multipleOf?: number;
  enum?: readonly number[];
  const?: number;
}

export interface BooleanSchema {
  type: 'boolean';
  const?: boolean;
}

export interface NullSchema {
  type: 'null';
}

/**
 * Constraints for objects. Unknown keys are violations unless
 * additionalProperties says otherwise. That default is the opposite of JSON
 * Schema's, on purpose: a config validator exists to catch typos, and a typo
 * in a key name is invisible under the permissive default.
 */
export interface ObjectSchema {
  type: 'object';
  properties?: Record<string, Schema>;
  required?: readonly string[];
  additionalProperties?: boolean | Schema;
}

export interface ArraySchema {
  type: 'array';
  items?: Schema;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
}

/**
 * Exactly one variant must match. When discriminator names a property, every
 * variant must be an object schema that pins that property to a distinct
 * const string, and branch election reads the property instead of trying all
 * variants. Without a discriminator, election falls back to minimal error
 * distance, and refuses to guess on ties.
 */
export interface OneOfSchema {
  oneOf: readonly Schema[];
  discriminator?: string;
}

export type Schema =
  | StringSchema
  | NumberSchema
  | BooleanSchema
  | NullSchema
  | ObjectSchema
  | ArraySchema
  | OneOfSchema;

/**
 * Thrown when the schema itself is malformed. A broken schema is a bug in the
 * calling program, not in the config being validated, so it is an exception
 * rather than a ValidationResult: returning it would let a typo in the schema
 * masquerade as a clean bill of health for the config.
 */
export class SchemaError extends Error {
  /** Every problem found in the schema, each a full sentence with a schema path. */
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    const first = problems[0] ?? 'unknown schema problem';
    super(
      problems.length === 1
        ? `Invalid schema: ${first}`
        : `Invalid schema with ${problems.length} problems. First: ${first}`,
    );
    this.name = 'SchemaError';
    this.problems = problems;
  }
}
