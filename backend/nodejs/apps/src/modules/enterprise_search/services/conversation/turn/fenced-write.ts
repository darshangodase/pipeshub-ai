import {
  createUnitOfWork,
  unitsAreAtomic,
} from '../../../../../libs/repositories/doc-store';
import type { Tx } from '../../../../../libs/repositories/uow';
import { isReplicaSet } from '../../../../../libs/utils/replica-set';
import { LeaseHandle, LeaseLostError } from './run-lease';

/**
 * Runs a terminal write only while the run still holds its lease. Where units of work are atomic (a replica set,
 * PostgreSQL) the renew and `fn` share one; on a standalone MongoDB they are sequential and a takeover between them is
 * accepted.
 */
export async function fencedWrite<T>(
  lease: LeaseHandle,
  fn: (tx: Tx | undefined) => Promise<T>,
): Promise<T> {
  const rs = isReplicaSet();
  if (!unitsAreAtomic(rs)) {
    if (!(await lease.renew())) throw new LeaseLostError(lease.runId);
    return fn(undefined);
  }
  return createUnitOfWork(rs).run(async (tx) => {
    if (!(await lease.renew(tx))) throw new LeaseLostError(lease.runId);
    return fn(tx);
  });
}
