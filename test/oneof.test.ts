import { describe, expect, it } from 'vitest';
import { validate, type Schema } from '../src/index.js';

/** A three variant cache config, discriminated by "kind". */
const cache: Schema = {
  oneOf: [
    {
      type: 'object',
      required: ['kind', 'maxEntries'],
      properties: {
        kind: { type: 'string', const: 'lru' },
        maxEntries: { type: 'integer', minimum: 1 },
      },
    },
    {
      type: 'object',
      required: ['kind', 'ttlSeconds'],
      properties: {
        kind: { type: 'string', const: 'ttl' },
        ttlSeconds: { type: 'integer', minimum: 1 },
      },
    },
    {
      type: 'object',
      required: ['kind'],
      properties: { kind: { type: 'string', const: 'none' } },
    },
  ],
  discriminator: 'kind',
};

describe('discriminated oneOf', () => {
  it('accepts a value matching its elected variant', () => {
    expect(validate({ kind: 'lru', maxEntries: 100 }, cache).ok).toBe(true);
    expect(validate({ kind: 'none' }, cache).ok).toBe(true);
  });

  it('reports only the elected variant, never the other variants', () => {
    // The naive validator reports every variant's internal failures: the ttl
    // variant's const mismatch and missing ttlSeconds, the none variant's
    // const mismatch, all noise from variants that were never intended.
    const result = validate({ kind: 'lru', maxEntries: 0 }, cache);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.path).toBe('$.maxEntries');
    expect(result.violations[0]?.code).toBe('number.minimum');
    for (const v of result.violations) {
      expect(v.message).not.toContain('ttlSeconds');
      expect(v.code).not.toBe('value.const');
    }
  });

  it('labels surfaced violations with the discriminator value', () => {
    const result = validate({ kind: 'lru', maxEntries: 0 }, cache);
    expect(result.violations[0]?.variant).toBe('lru');
  });

  it('reports a missing discriminator as one violation listing the tags', () => {
    const result = validate({ maxEntries: 100 }, cache);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('oneof.discriminator_missing');
    expect(result.violations[0]?.message).toContain('"lru"');
    expect(result.violations[0]?.message).toContain('"none"');
  });

  it('reports an unknown discriminator with a typo suggestion', () => {
    const result = validate({ kind: 'lru2', maxEntries: 100 }, cache);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('oneof.discriminator_unknown');
    expect(result.violations[0]?.message).toContain('"lru"');
  });

  it('reports a non object value as one type violation', () => {
    const result = validate('lru', cache);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('type.mismatch');
  });

  it('reports a non string discriminator value as unknown', () => {
    const result = validate({ kind: 3 }, cache);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('oneof.discriminator_unknown');
  });
});

describe('undiscriminated oneOf election', () => {
  it('accepts a value matching exactly one variant', () => {
    const schema: Schema = { oneOf: [{ type: 'string' }, { type: 'integer' }] };
    expect(validate('x', schema).ok).toBe(true);
    expect(validate(3, schema).ok).toBe(true);
  });

  it('refuses a value that satisfies more than one variant', () => {
    const schema: Schema = { oneOf: [{ type: 'number' }, { type: 'integer' }] };
    const result = validate(5, schema);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('oneof.multiple_match');
    expect(result.violations[0]?.message).toContain('variants 1 and 2');
    // 5.5 satisfies only the number variant, so it is unambiguous.
    expect(validate(5.5, schema).ok).toBe(true);
  });

  it('elects the variant whose root type matches the value', () => {
    // Both variants produce exactly one violation, so counting alone ties.
    // The string variant matches the value's type and must win: sending the
    // reader to make their string an integer would be reporting the wrong
    // variant's rules.
    const schema: Schema = {
      oneOf: [
        { type: 'integer', minimum: 5 },
        { type: 'string', minLength: 10 },
      ],
    };
    const result = validate('short', schema);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('string.min_length');
    expect(result.violations[0]?.variant).toBe('variant 2 of 2');
  });

  it('elects the variant with the fewest violations among type matches', () => {
    const schema: Schema = {
      oneOf: [
        {
          type: 'object',
          required: ['a', 'b', 'c'],
          properties: { a: { type: 'string' }, b: { type: 'string' }, c: { type: 'string' } },
        },
        { type: 'object', required: ['a'], properties: { a: { type: 'string' } } },
      ],
    };
    const result = validate({}, schema);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('object.required');
    expect(result.violations[0]?.variant).toBe('variant 2 of 2');
  });

  it('collapses tied variants that fail for identical reasons', () => {
    const schema: Schema = {
      oneOf: [
        { type: 'object', required: ['x'], properties: { x: { type: 'string' } } },
        { type: 'object', required: ['x'], properties: { x: { type: 'string' } }, additionalProperties: true },
      ],
    };
    const result = validate({}, schema);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('object.required');
    expect(result.violations[0]?.variant).toBe('variants 1 and 2 of 2');
  });

  it('refuses to elect between tied variants that fail for different reasons', () => {
    // Same path, same code, different missing property: electing either
    // variant would tell the reader to add a property the other variant
    // forbids. The honest report is the ambiguity itself.
    const schema: Schema = {
      oneOf: [
        { type: 'object', required: ['x'], properties: { x: { type: 'string' } } },
        { type: 'object', required: ['y'], properties: { y: { type: 'string' } } },
      ],
    };
    const result = validate({}, schema);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('oneof.no_single_closest');
    expect(result.violations[0]?.message).toContain('discriminator');
  });

  it('handles nested oneOf recursively', () => {
    const schema: Schema = {
      oneOf: [{ oneOf: [{ type: 'string' }, { type: 'integer' }] }, { type: 'boolean' }],
    };
    expect(validate('x', schema).ok).toBe(true);
    expect(validate(true, schema).ok).toBe(true);
  });

  it('keeps the inner variant label when a nested discriminated oneOf fails', () => {
    const outer: Schema = {
      oneOf: [
        {
          type: 'object',
          required: ['kind', 'cache'],
          properties: { kind: { type: 'string', const: 'app' }, cache },
        },
        {
          type: 'object',
          required: ['kind'],
          properties: { kind: { type: 'string', const: 'worker' } },
        },
      ],
      discriminator: 'kind',
    };
    const result = validate({ kind: 'app', cache: { kind: 'lru', maxEntries: 0 } }, outer);
    expect(result.violations).toHaveLength(1);
    // The violation came from the inner cache election, so the label that
    // helps the reader is "lru", not the outer "app".
    expect(result.violations[0]?.variant).toBe('lru');
    expect(result.violations[0]?.path).toBe('$.cache.maxEntries');
  });

  it('reports a type violation once when no variant matches the value type', () => {
    const schema: Schema = { oneOf: [{ type: 'string' }, { type: 'integer' }] };
    const result = validate(true, schema);
    // Both variants tie with one type.mismatch each but for different
    // expected types, so this is the no-single-closest refusal.
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('oneof.no_single_closest');
  });
});
