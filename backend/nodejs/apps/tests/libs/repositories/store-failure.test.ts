/**
 * `isStoreFailure`: which errors a consumer retries as a failure of the store, and which it drops as a failure of the
 * data that would come back on every retry.
 */
import { expect } from 'chai';
import {
  CheckViolation,
  ConnectionLost,
  DbFenced,
  DbOverloaded,
  DbReadOnly,
  InvalidData,
  PoolTimeout,
  SerializationFailure,
} from '../../../src/libs/db/errors';
import { ServiceUnavailableError } from '../../../src/libs/errors/http.errors';
import { isStoreFailure } from '../../../src/libs/repositories/store-failure';

describe('isStoreFailure', () => {
  it('counts a store that is frozen, fenced, busy or out of reach as a store failure', () => {
    for (const e of [
      new DbReadOnly(),
      new DbFenced(),
      new DbOverloaded('53300'),
      new ConnectionLost(false),
      new PoolTimeout(),
      new SerializationFailure(),
      new ServiceUnavailableError('Database is unavailable'),
    ])
      expect(isStoreFailure(e), e.constructor.name).to.equal(true);
  });

  it('does not count a value the database refuses as a store failure', () => {
    expect(isStoreFailure(new InvalidData('23502'))).to.equal(false);
    expect(isStoreFailure(new CheckViolation())).to.equal(false);
  });

  it('does not count an error that is not from a store', () => {
    expect(isStoreFailure(new Error('boom'))).to.equal(false);
  });
});
