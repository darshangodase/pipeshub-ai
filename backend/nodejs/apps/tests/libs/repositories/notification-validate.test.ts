/**
 * The check a store without a schema of its own runs on a new notification (`invalidNotificationPaths`), held to what
 * the document schema refuses for the same row.
 */
import { expect } from 'chai';
import { MongoNotificationRepository } from '../../../src/libs/repositories/notification/mongo';
import { invalidNotificationPaths } from '../../../src/libs/repositories/notification/validate';
import type { NewNotification } from '../../../src/libs/repositories/notification/types';

const valid = (): NewNotification => ({
  orgId: '650000000000000000000001',
  assignedTo: '650000000000000000000002',
  type: 'chat.shared',
});

const schemaPaths = (row: NewNotification): string[] =>
  new MongoNotificationRepository().invalidPaths(row).sort();

describe('invalidNotificationPaths', () => {
  it('finds nothing wrong with a valid row, with or without an id of its own', () => {
    expect(invalidNotificationPaths(valid())).to.deep.equal([]);
    expect(
      invalidNotificationPaths({ ...valid(), _id: '650000000000000000000003' }),
    ).to.deep.equal([]);
  });

  it('refuses an id of its own that is not an id, as the schema does', () => {
    const row = { ...valid(), _id: 'not-an-id' };
    expect(invalidNotificationPaths(row)).to.deep.equal(['_id']);
    expect(schemaPaths(row)).to.deep.equal(['_id']);
  });

  it('refuses a visible time that is an invalid date, as the schema does', () => {
    const row = { ...valid(), visibleAt: new Date(Number.NaN) };
    expect(invalidNotificationPaths(row)).to.deep.equal(['visibleAt']);
    expect(schemaPaths(row)).to.deep.equal(['visibleAt']);
    expect(
      invalidNotificationPaths({ ...valid(), visibleAt: new Date(0) }),
    ).to.deep.equal([]);
  });
});
