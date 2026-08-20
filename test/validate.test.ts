import { describe, expect, it } from 'vitest';
import { validate, type Schema } from '../src/index.js';

const port: Schema = { type: 'integer', minimum: 1, maximum: 65535 };

describe('scalar validation', () => {
  it('accepts a valid integer', () => {
    const result = validate(8080, port);
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
  });

  it('reports exactly one violation for a non numeric string against integer with bounds', () => {
    // The headline case: the naive validator reports the type error plus both
    // range errors. The range checks have an undecidable premise here.
    const result = validate('8o80', port);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('type.mismatch');
    const codes = result.violations.map((v) => v.code);
    expect(codes).not.toContain('number.minimum');
    expect(codes).not.toContain('number.maximum');
  });

  it('hints about quoting when a string parses cleanly as a number', () => {
    const result = validate('8080', port);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('type.mismatch');
    expect(result.violations[0]?.message).toContain('remove the quotes');
  });

  it('reports a range violation for a genuine out of range number', () => {
    const result = validate(0, port);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('number.minimum');
  });

  it('reports only not_integer for a fractional value inside the range', () => {
    const result = validate(3.5, port);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('type.not_integer');
  });

  it('reports both not_integer and maximum when both are genuinely violated', () => {
    // Integer-ness and range have independently decided premises once the
    // value is a number, so pruning must not collapse them into one.
    const result = validate(99999.5, port);
    const codes = result.violations.map((v) => v.code).sort();
    expect(codes).toEqual(['number.maximum', 'type.not_integer']);
  });

  it('stops at NaN without emitting range violations', () => {
    const result = validate(Number.NaN, port);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('type.nan');
  });

  it('checks exclusive bounds strictly', () => {
    const schema: Schema = { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 };
    expect(validate(0, schema).violations[0]?.code).toBe('number.exclusive_minimum');
    expect(validate(1, schema).violations[0]?.code).toBe('number.exclusive_maximum');
    expect(validate(0.5, schema).ok).toBe(true);
  });

  it('checks multipleOf with float tolerance', () => {
    const schema: Schema = { type: 'number', multipleOf: 0.1 };
    // 0.3 % 0.1 is nonzero in IEEE 754; a naive modulo check rejects it.
    expect(validate(0.3, schema).ok).toBe(true);
    expect(validate(0.35, schema).violations[0]?.code).toBe('number.multiple_of');
  });

  it('reports both pattern and length when both independently fail', () => {
    const schema: Schema = { type: 'string', minLength: 10, pattern: '^https://' };
    const result = validate('ftp://x', schema);
    const codes = result.violations.map((v) => v.code).sort();
    expect(codes).toEqual(['string.min_length', 'string.pattern']);
  });

  it('suppresses enum when the type is wrong', () => {
    const schema: Schema = { type: 'string', enum: ['debug', 'info', 'warn', 'error'] };
    const result = validate(42, schema);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('type.mismatch');
  });

  it('reports enum violations with a typo suggestion when one is close', () => {
    const schema: Schema = { type: 'string', enum: ['debug', 'info', 'warn', 'error'] };
    const result = validate('inf', schema);
    expect(result.violations[0]?.code).toBe('value.enum');
    expect(result.violations[0]?.message).toContain('"info"');
  });

  it('reports enum violations without a suggestion when nothing is close', () => {
    const schema: Schema = { type: 'string', enum: ['debug', 'info', 'warn', 'error'] };
    const result = validate('verbose', schema);
    expect(result.violations[0]?.code).toBe('value.enum');
    expect(result.violations[0]?.message).not.toContain('Did you mean');
  });

  it('validates number enums', () => {
    const schema: Schema = { type: 'integer', enum: [80, 443, 8080] };
    expect(validate(443, schema).ok).toBe(true);
    expect(validate(3000, schema).violations[0]?.code).toBe('value.enum');
  });

  it('validates const values', () => {
    const schema: Schema = { type: 'string', const: 'v2' };
    expect(validate('v2', schema).ok).toBe(true);
    expect(validate('v1', schema).violations[0]?.code).toBe('value.const');
  });

  it('validates boolean and null types', () => {
    expect(validate(true, { type: 'boolean' }).ok).toBe(true);
    expect(validate('true', { type: 'boolean' }).violations[0]?.code).toBe('type.mismatch');
    expect(validate(null, { type: 'null' }).ok).toBe(true);
    expect(validate(0, { type: 'null' }).violations[0]?.code).toBe('type.mismatch');
  });

  it('rejects an undefined root as value.missing', () => {
    const result = validate(undefined, port);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('value.missing');
    expect(result.violations[0]?.path).toBe('$');
  });
});

describe('object validation', () => {
  const server: Schema = {
    type: 'object',
    required: ['host', 'port'],
    properties: {
      host: { type: 'string', minLength: 1 },
      port,
      timeout: { type: 'integer', minimum: 0 },
    },
  };

  it('accepts a valid object', () => {
    expect(validate({ host: 'localhost', port: 8080 }, server).ok).toBe(true);
  });

  it('reports a missing required property exactly once, without descending into it', () => {
    const result = validate({ port: 8080 }, server);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('object.required');
    expect(result.violations[0]?.message).toContain('"host"');
  });

  it('describes the expected shape of a missing required property', () => {
    const result = validate({ host: 'localhost' }, server);
    expect(result.violations[0]?.message).toContain('an integer between 1 and 65535');
  });

  it('treats a present but undefined property as missing', () => {
    const result = validate({ host: undefined, port: 8080 }, server);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('object.required');
  });

  it('reports one violation for a wrong typed container, not one per nested rule', () => {
    // The naive validator descends into the string as if it were the object
    // and reports every nested rule as failed.
    const result = validate('not an object', server);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('type.mismatch');
  });

  it('reports one violation for a deeply required subtree that is entirely absent', () => {
    const nested: Schema = {
      type: 'object',
      required: ['server'],
      properties: { server },
    };
    const result = validate({}, nested);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('object.required');
  });

  it('flags unknown keys by default with a typo suggestion', () => {
    const result = validate({ host: 'x', port: 1, tiemout: 5 }, server);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('object.unknown_key');
    expect(result.violations[0]?.message).toContain('"timeout"');
  });

  it('flags unknown keys without a suggestion when nothing is close', () => {
    const result = validate({ host: 'x', port: 1, zzz: 5 }, server);
    expect(result.violations[0]?.code).toBe('object.unknown_key');
    expect(result.violations[0]?.message).not.toContain('Did you mean');
  });

  it('allows unknown keys when additionalProperties is true', () => {
    const schema: Schema = { ...server, additionalProperties: true };
    expect(validate({ host: 'x', port: 1, extra: 'anything' }, schema).ok).toBe(true);
  });

  it('validates unknown keys against an additionalProperties schema', () => {
    const schema: Schema = { type: 'object', additionalProperties: { type: 'string' } };
    const result = validate({ A: 'ok', B: 3 }, schema);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.path).toBe('$.B');
    expect(result.violations[0]?.code).toBe('type.mismatch');
  });

  it('rejects class instances as non plain objects', () => {
    const result = validate(new Date(), { type: 'object' });
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('type.nonplain');
  });

  it('rejects null where an object is expected', () => {
    const result = validate(null, server);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('type.mismatch');
  });

  it('rejects an array where an object is expected', () => {
    const result = validate([], server);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('type.mismatch');
  });

  it('reports a cycle instead of recursing forever', () => {
    const value: Record<string, unknown> = {};
    value['self'] = value;
    const schema: Schema = { type: 'object', properties: { self: { type: 'object' } } };
    const result = validate(value, schema);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('type.circular');
    expect(result.violations[0]?.path).toBe('$.self');
  });

  it('rejects non JSON leaf values', () => {
    const schema: Schema = { type: 'object', properties: { fn: { type: 'string' } } };
    const result = validate({ fn: () => 0 }, schema);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('type.mismatch');
  });
});

describe('array validation', () => {
  const list: Schema = { type: 'array', items: port, minItems: 1, maxItems: 3 };

  it('accepts a valid array', () => {
    expect(validate([80, 443], list).ok).toBe(true);
  });

  it('reports each broken item at its own indexed path', () => {
    const result = validate([80, 'x', 700000], list);
    expect(result.violations).toHaveLength(2);
    expect(result.violations[0]?.path).toBe('$[1]');
    expect(result.violations[0]?.code).toBe('type.mismatch');
    expect(result.violations[1]?.path).toBe('$[2]');
    expect(result.violations[1]?.code).toBe('number.maximum');
  });

  it('reports one violation for a wrong typed array, not one per item rule', () => {
    const result = validate({ 0: 80 }, list);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('type.mismatch');
  });

  it('reports length violations independently of item violations', () => {
    // minItems is decided by the array itself, so a broken item must not
    // suppress it: they are two genuine mistakes.
    const result = validate(['bad'], { type: 'array', items: port, minItems: 3 });
    const codes = result.violations.map((v) => v.code).sort();
    expect(codes).toEqual(['array.min_items', 'type.mismatch']);
  });

  it('detects duplicates under uniqueItems regardless of key order', () => {
    const schema: Schema = { type: 'array', uniqueItems: true };
    const result = validate([{ a: 1, b: 2 }, { b: 2, a: 1 }], schema);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.code).toBe('array.unique_items');
  });

  it('reports a value duplicated many times as one mistake, not one per copy', () => {
    const schema: Schema = { type: 'array', uniqueItems: true };
    const result = validate(['x', 'x', 'x', 'x'], schema);
    expect(result.violations).toHaveLength(1);
  });
});

describe('path formatting', () => {
  it('quotes keys that are not identifier shaped', () => {
    const schema: Schema = { type: 'object', properties: { 'weird key': { type: 'number' } } };
    const result = validate({ 'weird key': 'nope' }, schema);
    expect(result.violations[0]?.path).toBe('$["weird key"]');
  });

  it('builds nested paths through arrays and objects', () => {
    const schema: Schema = {
      type: 'object',
      properties: { servers: { type: 'array', items: { type: 'object', properties: { port } } } },
    };
    const result = validate({ servers: [{ port: 80 }, { port: -1 }] }, schema);
    expect(result.violations[0]?.path).toBe('$.servers[1].port');
  });
});
