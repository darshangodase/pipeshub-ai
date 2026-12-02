/**
 * Whether an error came from the document store itself (refused, unreachable, timed out, frozen), not from the data:
 * a consumer retries such a message rather than drop it. A PostgreSQL error about a value (one the database cannot
 * store, or one a column check refuses) is about the data, so it would fail the same way on every retry.
 */
import {
  CheckViolation,
  InvalidData,
  PgError,
  isConnectionLoss,
} from '../db/errors';
import { isRetryableStoreError } from './errors';
import { isMongoFailure } from './mongo';

const isDataError = (error: unknown): boolean =>
  error instanceof InvalidData || error instanceof CheckViolation;

export const isStoreFailure = (error: unknown): boolean =>
  isRetryableStoreError(error) ||
  isMongoFailure(error) ||
  (error instanceof PgError && !isDataError(error)) ||
  isConnectionLoss(error);
