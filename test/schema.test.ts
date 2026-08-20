import { describe, expect, it } from 'vitest';
import { SchemaError, checkSchema, formatReport, validate, type Schema } from '../src/index.js';

function problemsOf(schema: unknown): string[] {
  return checkSchema(schema);
}

describe('schema checking', () => {
  it('accepts a valid complex schema', () => {
    const schema: Schema = {
      type: 'object',
      required: ['a'],
      properties: {
        a: { type: 'string', minLength: 1 },
        b: { type: 'array', items: { type: 'integer', minimum: 0 }, uniqueItems: true },
        c: {
          oneOf: [
            { type: 'object', properties: { kind: { type: 'string', const: 'x' } } },
            { type: 'object', properties: { kind: { type: 'string', const: 'y' } } },
          ],
          discriminator: 'kind',
        },
      },
    };
    expect(problemsOf(schema)).toEqual([]);
  });

  it('rejects a typo in a keyword name with a suggestion', () => {
    const problems = problemsOf({ type: 'string', minLenght: 3 });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('"minLength"');
  });

  it('rejects a keyword placed on the wrong type, naming where it belongs', () => {
    const problems = problemsOf({ type: 'string', minimum: 1 });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('"minimum"');
    expect(problems[0]).toContain('number');
  });

  it('rejects an unknown type with a suggestion', () => {
    const problems = problemsOf({ type: 'strin' });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('"string"');
  });

  it('rejects a node with neither type nor oneOf', () => {
    expect(problemsOf({ minimum: 1 }).some((p) => p.includes('neither'))).toBe(true);
  });

  it('rejects a node with both type and oneOf', () => {
    const problems = problemsOf({ type: 'string', oneOf: [{ type: 'string' }] });
    expect(problems.some((p) => p.includes('both'))).toBe(true);
  });

  it('rejects contradictory numeric bounds', () => {
    const problems = problemsOf({ type: 'integer', minimum: 10, maximum: 5 });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('no number can satisfy');
  });

  it('rejects contradictory string lengths', () => {
    const problems = problemsOf({ type: 'string', minLength: 10, maxLength: 5 });
    expect(problems).toHaveLength(1);
  });

  it('rejects an invalid regular expression pattern', () => {
    const problems = problemsOf({ type: 'string', pattern: '([' });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('regular expression');
  });

  it('rejects declaring both inclusive and exclusive bounds on the same side', () => {
    const problems = problemsOf({ type: 'number', minimum: 1, exclusiveMinimum: 0 });
    expect(problems).toHaveLength(1);
  });

  it('rejects a non positive multipleOf', () => {
    expect(problemsOf({ type: 'number', multipleOf: 0 })).toHaveLength(1);
  });

  it('rejects an empty enum', () => {
    expect(problemsOf({ type: 'string', enum: [] })).toHaveLength(1);
  });

  it('rejects enum entries of the wrong type', () => {
    const problems = problemsOf({ type: 'string', enum: ['a', 2] });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('enum[1]');
  });

  it('rejects fractional enum entries on an integer schema', () => {
    expect(problemsOf({ type: 'integer', enum: [1, 2.5] })).toHaveLength(1);
  });

  it('rejects duplicate enum entries', () => {
    expect(problemsOf({ type: 'string', enum: ['a', 'a'] })).toHaveLength(1);
  });

  it('rejects enum combined with const', () => {
    const problems = problemsOf({ type: 'string', enum: ['a'], const: 'a' });
    expect(problems.some((p) => p.includes('enum') && p.includes('const'))).toBe(true);
  });

  it('rejects enum combined with range constraints as over constrained', () => {
    const problems = problemsOf({ type: 'integer', enum: [1, 2], minimum: 0 });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('redundant');
  });

  it('rejects a required name that no object could ever have', () => {
    const problems = problemsOf({
      type: 'object',
      required: ['porf'],
      properties: { port: { type: 'integer' } },
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('ever satisfy');
    expect(problems[0]).toContain('Did you mean "port"');
  });

  it('allows a required name outside properties when unknown keys are allowed', () => {
    const schema = {
      type: 'object',
      required: ['anything'],
      additionalProperties: true,
    };
    expect(problemsOf(schema)).toEqual([]);
  });

  it('rejects duplicate required entries', () => {
    const problems = problemsOf({ type: 'object', required: ['a', 'a'], additionalProperties: true });
    expect(problems).toHaveLength(1);
  });

  it('rejects an empty oneOf', () => {
    expect(problemsOf({ oneOf: [] })).toHaveLength(1);
  });

  it('rejects a discriminator on a non object variant', () => {
    const problems = problemsOf({ oneOf: [{ type: 'string' }], discriminator: 'kind' });
    expect(problems.some((p) => p.includes('object schema'))).toBe(true);
  });

  it('rejects a variant that does not pin the discriminator to a const', () => {
    const problems = problemsOf({
      oneOf: [{ type: 'object', properties: { kind: { type: 'string' } } }],
      discriminator: 'kind',
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('constant string');
  });

  it('rejects two variants sharing a discriminator tag', () => {
    const problems = problemsOf({
      oneOf: [
        { type: 'object', properties: { kind: { type: 'string', const: 'x' } } },
        { type: 'object', properties: { kind: { type: 'string', const: 'x' } } },
      ],
      discriminator: 'kind',
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('distinct');
  });

  it('rejects a schema cycle instead of recursing forever', () => {
    const node: Record<string, unknown> = { type: 'object' };
    node['properties'] = { child: node };
    const problems = problemsOf(node);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('cycle');
  });

  it('rejects a schema that is not an object at all', () => {
    expect(problemsOf('string').length).toBeGreaterThan(0);
    expect(problemsOf(null).length).toBeGreaterThan(0);
    expect(problemsOf([{ type: 'string' }]).length).toBeGreaterThan(0);
  });

  it('reports problems with schema paths pointing at the offending node', () => {
    const problems = problemsOf({
      type: 'object',
      properties: { retry: { type: 'object', properties: { count: { type: 'integr' } } } },
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('schema.properties.retry.properties.count');
  });
});

describe('SchemaError', () => {
  it('is thrown by validate for a malformed schema, carrying every problem', () => {
    const bad = { type: 'object', properties: { a: { type: 'string', minLenght: 1 }, b: { type: 'flag' } } };
    let caught: unknown;
    try {
      validate({}, bad as never);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SchemaError);
    const schemaError = caught as SchemaError;
    expect(schemaError.name).toBe('SchemaError');
    expect(schemaError.problems).toHaveLength(2);
    expect(schemaError.message).toContain('2 problems');
  });

  it('never reports a schema bug as a config validation result', () => {
    // A malformed schema must not produce ok: true for a config it cannot
    // actually check.
    expect(() => validate({ port: 80 }, { type: 'objct' } as never)).toThrow(SchemaError);
  });
});

describe('formatReport', () => {
  it('formats a clean result', () => {
    expect(formatReport(validate(1, { type: 'integer' }))).toBe('No problems found.');
  });

  it('formats violations with paths, variants, and messages', () => {
    const schema: Schema = {
      oneOf: [
        {
          type: 'object',
          required: ['kind', 'n'],
          properties: { kind: { type: 'string', const: 'a' }, n: { type: 'integer', minimum: 1 } },
        },
        {
          type: 'object',
          required: ['kind'],
          properties: { kind: { type: 'string', const: 'b' } },
        },
      ],
      discriminator: 'kind',
    };
    const report = formatReport(validate({ kind: 'a', n: 0 }, schema));
    expect(report).toContain('1 problem found.');
    expect(report).toContain('$.n (variant: a)');
    expect(report).toContain('below the minimum');
  });
});
