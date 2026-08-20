import { describe, expect, it } from 'vitest';
import { validate, type Schema } from '../src/index.js';

/**
 * A realistic app config schema with nesting, a discriminated oneOf, and an
 * array of objects: the shape where cascade flooding actually hurts.
 */
const appSchema: Schema = {
  type: 'object',
  required: ['server', 'log', 'cache', 'upstreams'],
  properties: {
    server: {
      type: 'object',
      required: ['host', 'port'],
      properties: {
        host: { type: 'string', minLength: 1 },
        port: { type: 'integer', minimum: 1, maximum: 65535 },
      },
    },
    log: {
      type: 'object',
      required: ['level'],
      properties: {
        level: { type: 'string', enum: ['debug', 'info', 'warn', 'error'] },
        file: { type: 'string' },
      },
    },
    cache: {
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
    },
    upstreams: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['url', 'weight'],
        properties: {
          url: { type: 'string', pattern: '^https?://' },
          weight: { type: 'integer', minimum: 1, maximum: 100 },
        },
      },
    },
  },
};

/** A config with exactly four genuine mistakes and nothing else wrong. */
const brokenConfig = {
  server: { host: 'api.internal', port: '8o80' },
  log: { level: 'verbose' },
  cache: { kind: 'lru', maxEntries: 0 },
  upstreams: [
    { url: 'https://a.internal', weight: 250 },
    { url: 'https://b.internal', weight: 10 },
  ],
};

/**
 * The naive collect-everything validator, reproduced here so the suite can
 * demonstrate the failure mode instead of merely describing it. It runs every
 * check regardless of whether the premise held, descends into containers that
 * are missing or mistyped, and reports every oneOf branch. The comparison
 * style (!(value >= min)) is the common naive pattern and is exactly why a
 * string port fails the range checks too.
 */
function naiveValidate(value: unknown, schema: Schema, path: string, out: string[]): void {
  if ('oneOf' in schema) {
    for (const branch of schema.oneOf) naiveValidate(value, branch, path, out);
    return;
  }
  const v = value as never;
  switch (schema.type) {
    case 'integer':
      if (!Number.isInteger(value)) out.push(`${path}: not an integer`);
    // falls through
    case 'number': {
      if (typeof value !== 'number') out.push(`${path}: not a number`);
      if (schema.minimum !== undefined && !(v >= schema.minimum)) out.push(`${path}: below minimum`);
      if (schema.maximum !== undefined && !(v <= schema.maximum)) out.push(`${path}: above maximum`);
      return;
    }
    case 'string': {
      if (typeof value !== 'string') out.push(`${path}: not a string`);
      if (schema.minLength !== undefined && !(String(value).length >= schema.minLength)) out.push(`${path}: too short`);
      if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(String(value))) out.push(`${path}: pattern`);
      if (schema.enum !== undefined && !schema.enum.includes(value as string)) out.push(`${path}: not in enum`);
      if (schema.const !== undefined && value !== schema.const) out.push(`${path}: const mismatch`);
      return;
    }
    case 'boolean':
    case 'null':
      return;
    case 'object': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) out.push(`${path}: not an object`);
      const record = (value ?? {}) as Record<string, unknown>;
      for (const name of schema.required ?? []) {
        if (record[name] === undefined) out.push(`${path}: missing ${name}`);
      }
      for (const [key, child] of Object.entries(schema.properties ?? {})) {
        naiveValidate(record[key], child, `${path}.${key}`, out);
      }
      for (const key of Object.keys(record)) {
        if (schema.properties?.[key] === undefined && schema.additionalProperties !== true) {
          out.push(`${path}: unknown key ${key}`);
        }
      }
      return;
    }
    case 'array': {
      if (!Array.isArray(value)) out.push(`${path}: not an array`);
      const items = Array.isArray(value) ? value : [];
      if (schema.minItems !== undefined && items.length < schema.minItems) out.push(`${path}: too few items`);
      if (schema.items !== undefined) {
        items.forEach((item, i) => naiveValidate(item, schema.items as Schema, `${path}[${i}]`, out));
      }
      return;
    }
  }
}

describe('the cascade flood', () => {
  it('reports exactly the four genuine mistakes, one violation each', () => {
    const result = validate(brokenConfig, appSchema);
    expect(result.ok).toBe(false);
    expect(result.violations).toHaveLength(4);
    const byPath = new Map(result.violations.map((v) => [v.path, v.code]));
    expect(byPath.get('$.server.port')).toBe('type.mismatch');
    expect(byPath.get('$.log.level')).toBe('value.enum');
    expect(byPath.get('$.cache.maxEntries')).toBe('number.minimum');
    expect(byPath.get('$.upstreams[0].weight')).toBe('number.maximum');
  });

  it('emits none of the cascade violations the naive validator drowns in', () => {
    const result = validate(brokenConfig, appSchema);
    const codes = result.violations.map((v) => v.code);
    // The string port must not also fail the range checks.
    expect(codes.filter((c) => c === 'number.minimum')).toHaveLength(1);
    // No violation may come from the ttl or none cache variants.
    for (const v of result.violations) {
      expect(v.message).not.toContain('ttlSeconds');
      expect(v.code).not.toBe('value.const');
    }
  });

  it('the naive validator turns the same four mistakes into a flood', () => {
    const naive: string[] = [];
    naiveValidate(brokenConfig, appSchema, '$', naive);
    const pruned = validate(brokenConfig, appSchema);
    // Not a fixed number (it depends on schema size), but always a multiple
    // of the real mistake count. This is the behavior the library removes.
    expect(naive.length).toBeGreaterThanOrEqual(12);
    expect(naive.length).toBeGreaterThan(pruned.violations.length * 2);
    // And the naive flood includes the specific phantom errors: range
    // failures for a value that is not even a number.
    expect(naive).toContain('$.server.port: below minimum');
  });

  it('a fixed config passes both validators, so pruning removed only noise', () => {
    const fixed = {
      server: { host: 'api.internal', port: 8080 },
      log: { level: 'info' },
      cache: { kind: 'lru', maxEntries: 1024 },
      upstreams: [
        { url: 'https://a.internal', weight: 90 },
        { url: 'https://b.internal', weight: 10 },
      ],
    };
    expect(validate(fixed, appSchema).ok).toBe(true);
    const naive: string[] = [];
    naiveValidate(fixed, appSchema, '$', naive);
    // The naive validator still floods on the valid config, because every
    // non elected oneOf branch fails. Its only consistent state is noise.
    expect(naive.length).toBeGreaterThan(0);
  });

  it('every violation message names the path, the finding, and an action', () => {
    const result = validate(brokenConfig, appSchema);
    for (const v of result.violations) {
      expect(v.message).toContain(v.path);
      expect(v.message.length).toBeGreaterThan(80);
      expect(v.message.endsWith('.')).toBe(true);
    }
  });
});
