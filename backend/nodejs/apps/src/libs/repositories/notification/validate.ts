/**
 * The fields of a new notification a store refuses, as the document schema checks them: the org and the recipient
 * must be ids, the type must be set, and the severity, status and origin must be one of their values. A store with no
 * schema of its own checks a row with these rules before an insert, which would refuse the whole batch for it.
 */
import { isValidId } from '../ids';
import type { NewNotification } from './types';

const SEVERITIES = ['info', 'warning', 'error', 'critical', 'success'];
const STATUSES = ['read', 'unread', 'archived'];
const ORIGINS = [
  'Connector Service',
  'Indexing Service',
  'AI Service',
  'External Service',
];

const isId = (v: unknown): boolean =>
  (typeof v === 'string' && isValidId(v)) ||
  (typeof v === 'object' &&
    v !== null &&
    (v as { _bsontype?: unknown })._bsontype === 'ObjectId');

const oneOf = (v: unknown, values: readonly string[]): boolean =>
  v === undefined ||
  v === null ||
  (typeof v === 'string' && values.includes(v));

const isDateLike = (v: unknown): boolean =>
  v === undefined ||
  v === null ||
  (v instanceof Date && !Number.isNaN(v.getTime())) ||
  ((typeof v === 'string' || typeof v === 'number') &&
    !Number.isNaN(new Date(v).getTime()));

export function invalidNotificationPaths(row: NewNotification): string[] {
  const out: string[] = [];
  if (!isId(row.orgId)) out.push('orgId');
  if (typeof row.type !== 'string' || row.type === '') out.push('type');
  if (!oneOf(row.severity, SEVERITIES)) out.push('severity');
  if (!oneOf(row.status, STATUSES)) out.push('status');
  if (!oneOf(row.originService, ORIGINS)) out.push('originService');
  if (!isId(row.assignedTo)) out.push('assignedTo');
  if (
    row.deletedBy !== undefined &&
    row.deletedBy !== null &&
    !isId(row.deletedBy)
  )
    out.push('deletedBy');
  if (!isDateLike(row.visibleAt)) out.push('visibleAt');
  // a row may name its own id (the store then keeps it); one that is not an id would be stored under a new one
  if (row._id !== undefined && row._id !== null && !isId(row._id))
    out.push('_id');
  return out;
}
