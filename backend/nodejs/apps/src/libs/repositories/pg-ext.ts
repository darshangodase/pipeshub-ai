/**
 * Writes to a row's `ext` (the fields a build's own schema adds, `extension-fields.ts`), as the document store applies
 * the same operators to the document: a set (also of a dotted path), a removal, an increment, an add to an array unless
 * the value is there, a removal from an array of every equal value.
 */
import { fill, type Params } from './pg-util';
import { encodeExt } from './extension-fields';

export interface ExtWrite {
  set: Array<[string, unknown]>;
  unset: string[];
  inc: Array<[string, number]>;
  addToSet: Array<[string, unknown]>;
  pull: Array<[string, unknown]>;
}

export const NO_EXT_WRITE = (): ExtWrite => ({
  set: [],
  unset: [],
  inc: [],
  addToSet: [],
  pull: [],
});

export const isEmptyExtWrite = (w: ExtWrite): boolean =>
  w.set.length +
    w.unset.length +
    w.inc.length +
    w.addToSet.length +
    w.pull.length ===
  0;

const JSON_VALUE = '@{V}::jsonb';
const TEXT_PATH = '@{V}::text[]';
const MERGE = '(@{E} || @{V})';
const REMOVE = '(@{E} #- @{AT})';
const AT_PATH = 'jsonb_set(@{E}, @{AT}, @{V}, true)';
const PARENT = "COALESCE((@{E}) #> @{AT}, '{}'::jsonb)";
const LIST = "COALESCE((@{E}) #> @{AT}, '[]'::jsonb)";
const INCREMENTED =
  'to_jsonb(COALESCE(((@{E}) #>> @{AT})::numeric, 0) + @{N}::numeric)';
/**
 * Adds the value unless an element of the list equals it. Containment (`@>`) would not do: `[[1,2]]` contains `[[1]]`,
 * so adding `[1]` there would be skipped although no element is `[1]`. A value that is not a list is handled as before.
 */
const ADDED =
  "CASE WHEN jsonb_typeof(@{L}) <> 'array' THEN @{L} || jsonb_build_array(@{V}) WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(@{L}) AS x(v) WHERE x.v = @{V}) THEN @{L} ELSE @{L} || jsonb_build_array(@{V}) END";
const PULLED =
  "COALESCE((SELECT jsonb_agg(x.v ORDER BY x.n) FROM jsonb_array_elements(@{L}) WITH ORDINALITY AS x(v, n) WHERE x.v <> @{V}), '[]'::jsonb)";
/** A removal from an array that is not there leaves the value as it is, as the document store does. */
const IF_LISTED = 'CASE WHEN (@{E}) #> @{AT} IS NULL THEN @{E} ELSE @{W} END';
/**
 * `@{B}` with the value `@{E}` named once as `b.e`. A step names the value before it several times, so without this
 * the statement would hold each earlier step many times over, and grow exponentially with the number of writes.
 * `OFFSET 0` keeps the planner from putting the value back in place of each name, which would grow it the same way.
 */
const BOUND = '(SELECT @{B} FROM (SELECT @{E} AS e OFFSET 0) AS b)';
const BOUND_VALUE = 'b.e';

const jsonParam = (p: Params, v: unknown): string =>
  fill(JSON_VALUE, { V: p.add(JSON.stringify(encodeExt(v) ?? null)) });

const pathParam = (p: Params, path: readonly string[]): string =>
  fill(TEXT_PATH, { V: p.add(path) });

/** `expr` with `value` at `path`, its missing parents made empty objects first (as the document store creates them). */
function setPath(
  expr: string,
  path: readonly string[],
  value: string,
  p: Params,
): string {
  let e = expr;
  for (let i = 1; i < path.length; i += 1) {
    const at = pathParam(p, path.slice(0, i));
    e = bound(e, (b) =>
      fill(AT_PATH, { E: b, AT: at, V: fill(PARENT, { E: b, AT: at }) }),
    );
  }
  return fill(AT_PATH, { E: e, AT: pathParam(p, path), V: value });
}

/** `body` of the value `expr`, where `body` names that value by the one name it is given. */
const bound = (expr: string, body: (value: string) => string): string =>
  fill(BOUND, { B: body(BOUND_VALUE), E: expr });

/** The value of the jsonb column `column` after the writes, or undefined when there are none. */
export function extAfter(
  column: string,
  w: ExtWrite,
  p: Params,
): string | undefined {
  if (isEmptyExtWrite(w)) return undefined;
  let e = column;
  const top = w.set.filter(([path]) => !path.includes('.'));
  if (top.length > 0)
    e = fill(MERGE, { E: e, V: jsonParam(p, Object.fromEntries(top)) });
  for (const [path, v] of w.set.filter(([f]) => f.includes('.')))
    e = setPath(e, path.split('.'), jsonParam(p, v), p);
  for (const path of w.unset)
    e = fill(REMOVE, { E: e, AT: pathParam(p, path.split('.')) });
  for (const [path, n] of w.inc) {
    const steps = path.split('.');
    e = bound(e, (b) => {
      const value = fill(INCREMENTED, {
        E: b,
        AT: pathParam(p, steps),
        N: p.add(n),
      });
      return setPath(b, steps, value, p);
    });
  }
  for (const [path, v] of w.addToSet) {
    const steps = path.split('.');
    e = bound(e, (b) => {
      const list = fill(LIST, { E: b, AT: pathParam(p, steps) });
      return setPath(b, steps, fill(ADDED, { L: list, V: jsonParam(p, v) }), p);
    });
  }
  for (const [path, v] of w.pull) {
    const steps = path.split('.');
    e = bound(e, (b) => {
      const at = pathParam(p, steps);
      const list = fill(LIST, { E: b, AT: at });
      const pulled = setPath(
        b,
        steps,
        fill(PULLED, { L: list, V: jsonParam(p, v) }),
        p,
      );
      return fill(IF_LISTED, { E: b, AT: at, W: pulled });
    });
  }
  return e;
}
