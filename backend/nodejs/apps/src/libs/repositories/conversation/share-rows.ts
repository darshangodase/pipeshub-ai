/**
 * A chat's share rows on PostgreSQL. The default build keeps them in `conversation.chat_session_members`. Reads go through
 * `conversation.share_rows` (the rows) and `conversation.session_members` (who is a member, at which level), which a build
 * that keeps share rows of its own replaces in its own revision. A write replaces the list as a whole, as the document
 * store replaced its `sharedWith` array; such a build registers its own writer too.
 */
import type { Tx as PgKernelTx } from '../../db';
import { schemaExtensions } from '../../../edition-schemas';
import { replaceMembers, type MemberInput } from '../members';
import { oidOf } from '../pg-util';

/** Writes the share rows of chat `sessionId` (in the unit's org) as `rows` names them, the order kept. */
export type ShareRowsWriter = (
  k: PgKernelTx,
  sessionId: string,
  rows: readonly unknown[],
) => Promise<void>;

/** A row as the default build keeps it: the person, the access level, and the entry id when the caller names one. */
const memberOf = (row: unknown): MemberInput => {
  const m = (row ?? {}) as {
    _id?: unknown;
    userId?: unknown;
    accessLevel?: unknown;
  };
  const entry = oidOf(m._id);
  return {
    ...(entry !== undefined && { _id: entry }),
    userId: oidOf(m.userId) ?? String(m.userId),
    accessLevel: m.accessLevel === 'write' ? 'write' : 'read',
  };
};

const defaultWriter: ShareRowsWriter = (k, sessionId, rows) =>
  replaceMembers(k, 'chat', sessionId, rows.map(memberOf));

let override: ShareRowsWriter | undefined;

/** Another writer than the build's schema names (a test); `undefined` goes back to the build's. */
export function registerShareRowsWriter(w: ShareRowsWriter | undefined): void {
  override = w;
}

/** The writer of this build's share rows (read when asked: the schema modules may load after this one). */
export const writeShareRows: ShareRowsWriter = (k, sessionId, rows) =>
  (override ?? schemaExtensions.shareRowsWriter ?? defaultWriter)(
    k,
    sessionId,
    rows,
  );
