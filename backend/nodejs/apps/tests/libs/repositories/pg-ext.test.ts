/**
 * The SQL `extAfter` builds for writes to a row's `ext`: each step names the value before it once, so the statement
 * grows with the number of writes and not exponentially (what each operator does to a real row is in
 * tests/stores/pg-extension-fields.itest.ts).
 */
import { expect } from 'chai';
import { NO_EXT_WRITE, extAfter } from '../../../src/libs/repositories/pg-ext';
import { Params } from '../../../src/libs/repositories/pg-util';

const sqlFor = (adds: number): string => {
  const w = NO_EXT_WRITE();
  for (let i = 0; i < adds; i += 1) w.addToSet.push([`nested.l${i}`, 'x']);
  return extAfter('s.ext', w, new Params()) as string;
};

describe('extAfter', () => {
  it('names the column once, however many writes follow it', () => {
    const sql = sqlFor(12);
    expect(sql.split('s.ext').length - 1).to.equal(1);
  });

  it('grows by about the same amount for each further write', () => {
    const step = sqlFor(7).length - sqlFor(6).length;
    expect(sqlFor(12).length).to.be.below(sqlFor(6).length + 7 * step);
  });

  it('applies every kind of write in one value, with its values bound', () => {
    const w = NO_EXT_WRITE();
    w.set.push(['tag', 'a'], ['nested.n', 1]);
    w.unset.push('when');
    w.inc.push(['count', 2]);
    w.addToSet.push(['list', 'b']);
    w.pull.push(['list', 'c']);
    const p = new Params();
    const sql = extAfter('q.ext', w, p) as string;
    expect(sql.split('q.ext').length - 1).to.equal(1);
    expect(p.values).to.deep.include('{"tag":"a"}');
    expect(p.values).to.deep.include(['list']);
    expect(sql).to.not.contain('@{');
  });

  it('writes nothing when there is nothing to write', () => {
    expect(extAfter('ext', NO_EXT_WRITE(), new Params())).to.equal(undefined);
  });
});
