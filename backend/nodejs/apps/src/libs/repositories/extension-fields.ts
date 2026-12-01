import { schemaExtensions } from '../../edition-schemas';

/**
 * The fields a build's own schema adds to a chat, to one of its messages, or to a project. The document store keeps them
 * in the document; PostgreSQL keeps them in the row's `ext` (jsonb), so a build needs no column of its own for them. The
 * default build adds none: its rows hold `{}`, and every path here is a no-op for it.
 */

export interface ExtensionField {
  /** The value a new row starts with when the write names none, as the schema's default; absent: none. */
  readonly initial?: () => unknown;
  /** Left out of a read unless the read names it, as the schema's `select: false`. */
  readonly hidden?: boolean;
}

export interface ExtensionFields {
  readonly session: Readonly<Record<string, ExtensionField>>;
  readonly message: Readonly<Record<string, ExtensionField>>;
  readonly project: Readonly<Record<string, ExtensionField>>;
}

export type ExtensionTarget = keyof ExtensionFields;

let override: ExtensionFields | undefined;

/** Another set of fields than the build's schema names (a test); `undefined` goes back to the schema's. */
export function registerExtensionFields(
  fields: ExtensionFields | undefined,
): void {
  override = fields;
}

/** The fields the build's schema extensions add (read when asked: the schema modules may load after this one). */
export const extensionFields = (): ExtensionFields =>
  override ?? schemaExtensions.extensionFields;

/** Whether `field` is one a build's schema adds to `target`. */
export const isExtensionField = (
  target: ExtensionTarget,
  field: string,
): boolean =>
  Object.prototype.hasOwnProperty.call(extensionFields()[target], field);

const isDriverId = (v: object): boolean =>
  (v as { _bsontype?: unknown })._bsontype === 'ObjectId';

const isPlain = (v: object): boolean => {
  const proto = Object.getPrototypeOf(v) as unknown;
  return proto === Object.prototype || proto === null;
};

/**
 * A value as `ext` keeps it: JSON in which a date is `{"$date": "<ISO>"}` (so a read gives back a date, as the document
 * store does), a driver id is its hex string (as every plain row has it), a map is an object; `undefined` is left out.
 */
export function encodeExt(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v;
  if (v instanceof Date) return { $date: v.toISOString() };
  if (isDriverId(v)) return (v as { toHexString(): string }).toHexString();
  if (v instanceof Map)
    return encodeExt(Object.fromEntries(v as Map<string, unknown>));
  if (Array.isArray(v)) return v.map((x) => encodeExt(x));
  const source =
    isPlain(v) || typeof (v as { toObject?: unknown }).toObject !== 'function'
      ? (v as Record<string, unknown>)
      : (v as { toObject: () => Record<string, unknown> }).toObject();
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(source)) {
    if (x !== undefined) out[k] = encodeExt(x);
  }
  return out;
}

/** The value `encodeExt` stored, with its dates back. */
export function decodeExt(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => decodeExt(x));
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length === 1 && keys[0] === '$date' && typeof o.$date === 'string')
    return new Date(o.$date);
  const out: Record<string, unknown> = {};
  for (const k of keys) out[k] = decodeExt(o[k]);
  return out;
}

/** The extension fields of a row being written, with the initial values of those the write names none for. */
export function extOfNewRow(
  target: ExtensionTarget,
  fields: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(extensionFields()[target])) {
    const given = fields[name];
    const value = given === undefined ? spec.initial?.() : given;
    if (value !== undefined) out[name] = encodeExt(value);
  }
  return out;
}

/** The extension fields a read returns from a row's `ext`: every one but the hidden ones it does not name. */
export function extOfRead(
  target: ExtensionTarget,
  ext: unknown,
  named: readonly string[] = [],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (ext === null || typeof ext !== 'object') return out;
  for (const [name, value] of Object.entries(ext as Record<string, unknown>)) {
    if (
      extensionFields()[target][name]?.hidden === true &&
      !named.includes(name)
    )
      continue;
    out[name] = decodeExt(value);
  }
  return out;
}

/** The fields a build's schema adds, as a copy read them from the document store (dates already tagged), for `ext`. */
export function extOfCopy(
  target: ExtensionTarget,
  doc: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(extensionFields()[target]))
    if (doc[name] !== undefined) out[name] = doc[name];
  return out;
}
