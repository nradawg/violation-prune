/**
 * Formatting and description helpers shared by the validator and the schema
 * checker. Everything here is about producing messages a human can act on
 * without opening the schema file.
 */

import type { Schema } from './types.js';

export type PathSegment = string | number;

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * Renders a path as "$.server.ports[0]". Keys that are not identifier shaped
 * are quoted ("$[\"my key\"]") so the path can be pasted into code or jq
 * without silently pointing somewhere else.
 */
export function formatPath(segments: readonly PathSegment[]): string {
  let out = '$';
  for (const seg of segments) {
    if (typeof seg === 'number') out += `[${seg}]`;
    else if (IDENT.test(seg)) out += `.${seg}`;
    else out += `[${JSON.stringify(seg)}]`;
  }
  return out;
}

/** Classic two row Levenshtein. Small inputs only (key names), so O(n*m) is fine. */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  let prev: number[] = [];
  for (let j = 0; j <= b.length; j++) prev.push(j);
  for (let i = 1; i <= a.length; i++) {
    const next: number[] = [i];
    for (let j = 1; j <= b.length; j++) {
      const substitution = (prev[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      const deletion = (prev[j] ?? 0) + 1;
      const insertion = (next[j - 1] ?? 0) + 1;
      next.push(Math.min(substitution, deletion, insertion));
    }
    prev = next;
  }
  return prev[b.length] ?? 0;
}

/**
 * Returns the closest candidate when it is close enough to be a plausible
 * typo, otherwise undefined. The threshold scales with length because a two
 * edit distance on a three letter word is a different word, not a typo.
 */
export function suggest(input: string, candidates: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = Infinity;
  for (const candidate of candidates) {
    const d = levenshtein(input.toLowerCase(), candidate.toLowerCase());
    if (d < bestDistance) {
      bestDistance = d;
      best = candidate;
    }
  }
  if (best === undefined) return undefined;
  const limit = best.length <= 4 ? 1 : 2;
  return bestDistance > 0 && bestDistance <= limit ? best : undefined;
}

/** True for objects that could have come from JSON.parse: prototype is Object.prototype or null. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export type JsonType = 'string' | 'number' | 'boolean' | 'null' | 'object' | 'array' | 'nonjson';

export function jsonTypeOf(value: unknown): JsonType {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  switch (typeof value) {
    case 'string':
      return 'string';
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'object':
      return isPlainObject(value) ? 'object' : 'nonjson';
    default:
      return 'nonjson';
  }
}

/**
 * Deterministic serialization with sorted object keys, used to compare values
 * for uniqueItems. JSON.stringify alone is order sensitive, so two equal
 * objects written in different key order would wrongly count as distinct.
 * Cycles serialize to a fixed token instead of overflowing the stack.
 */
export function canonical(value: unknown, seen: object[] = []): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? String(value);
  }
  if (seen.includes(value)) return '"[circular]"';
  seen.push(value);
  let out: string;
  if (Array.isArray(value)) {
    out = `[${value.map((item) => canonical(item, seen)).join(',')}]`;
  } else {
    const keys = Object.keys(value).sort();
    out = `{${keys
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k], seen)}`)
      .join(',')}}`;
  }
  seen.pop();
  return out;
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}...`;
}

/** Renders a list of scalar values for a message: "debug", "info", 3, 5. */
export function quoteList(items: readonly (string | number | boolean)[]): string {
  return items.map((item) => (typeof item === 'string' ? JSON.stringify(item) : String(item))).join(', ');
}

/** Describes the value actually found, precisely enough to recognize it in the config file. */
export function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return `an array of ${value.length} item${value.length === 1 ? '' : 's'}`;
  switch (typeof value) {
    case 'string':
      return `the string ${JSON.stringify(truncate(value, 60))}`;
    case 'number':
      return Number.isNaN(value) ? 'NaN' : `the number ${value}`;
    case 'boolean':
      return `the boolean ${value}`;
    case 'object': {
      if (isPlainObject(value)) {
        const keys = Object.keys(value);
        if (keys.length === 0) return 'an empty object';
        return `an object with key${keys.length === 1 ? '' : 's'} ${quoteList(keys.slice(0, 5))}${keys.length > 5 ? ' and more' : ''}`;
      }
      const name = (value as { constructor?: { name?: string } }).constructor?.name ?? 'class';
      return `a ${name} instance, which is not a plain JSON object`;
    }
    default:
      return `a ${typeof value} value, which cannot appear in JSON`;
  }
}

/** Describes what the schema wanted, in the same register as describeValue. */
export function describeSchema(schema: Schema): string {
  if ('oneOf' in schema) {
    const n = schema.oneOf.length;
    return schema.discriminator === undefined
      ? `a value matching exactly one of ${n} variants`
      : `an object matching one of ${n} variants selected by its ${JSON.stringify(schema.discriminator)} property`;
  }
  switch (schema.type) {
    case 'string': {
      if (schema.const !== undefined) return `exactly the string ${JSON.stringify(schema.const)}`;
      if (schema.enum !== undefined) return `one of the strings ${quoteList(schema.enum)}`;
      const parts: string[] = [];
      if (schema.minLength !== undefined) parts.push(`at least ${schema.minLength} character${schema.minLength === 1 ? '' : 's'}`);
      if (schema.maxLength !== undefined) parts.push(`at most ${schema.maxLength} character${schema.maxLength === 1 ? '' : 's'}`);
      if (schema.pattern !== undefined) parts.push(`matching the pattern /${schema.pattern}/`);
      return parts.length === 0 ? 'a string' : `a string of ${parts.join(', ')}`;
    }
    case 'number':
    case 'integer': {
      const noun = schema.type === 'integer' ? 'an integer' : 'a number';
      if (schema.const !== undefined) return `exactly the number ${schema.const}`;
      if (schema.enum !== undefined) return `one of the numbers ${quoteList(schema.enum)}`;
      const lo = schema.minimum ?? schema.exclusiveMinimum;
      const hi = schema.maximum ?? schema.exclusiveMaximum;
      if (lo !== undefined && hi !== undefined) return `${noun} between ${lo} and ${hi}`;
      if (lo !== undefined) return `${noun} of at least ${lo}`;
      if (hi !== undefined) return `${noun} of at most ${hi}`;
      return noun;
    }
    case 'boolean':
      return schema.const !== undefined ? `exactly the boolean ${schema.const}` : 'a boolean';
    case 'null':
      return 'null';
    case 'object':
      return 'an object';
    case 'array':
      return 'an array';
  }
}
