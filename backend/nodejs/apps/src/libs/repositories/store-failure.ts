/**
 * Whether an error came from the document store itself (refused, unreachable, timed out, frozen), not from the data:
 * a consumer retries such a message rather than drop it.
 */
import { PgError, isConnectionLoss } from '../db/errors';
import { isRetryableStoreError } from './errors';
import { isMongoFailure } from './mongo';

export const isStoreFailure = (error: unknown): boolean =>
  isRetryableStoreError(error) ||
  isMongoFailure(error) ||
  error instanceof PgError ||
  isConnectionLoss(error);
