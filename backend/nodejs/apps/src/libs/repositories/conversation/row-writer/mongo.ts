/**
 * The row writer on MongoDB: every write of a chat's message rows takes a change stamp from its session's `rev`, one
 * per row, so a reader holding a `rev` can ask for exactly the rows changed after it (the row-writer inventory test
 * holds every other write of the collection to that). The rows come sealed (`sealAnswerForStorage`) from the caller;
 * what leaves never carries a label.
 */
import mongoose from 'mongoose';
import { ChatSession } from '../../../../modules/enterprise_search/schema/chat.session.schema';
import {
  ChatSessionMessage,
  NOT_REMOVED,
} from '../../../../modules/enterprise_search/schema/chat.session.message.schema';
import {
  archivedLabelHistory,
  replacedLabelHistory,
  withoutLabelFields,
  type StoredLabelFields,
} from '../../../../modules/enterprise_search/services/conversation/privacy/label';
import type {
  IFeedback,
  IMessage,
} from '../../../../modules/enterprise_search/types/conversation.interfaces';
import { NotFoundError } from '../../../errors/http.errors';
import { newObjectId } from '../../ids';
import { sessionOf } from '../../mongo';
import { toPlain } from '../../plain';
import type { Tx } from '../../uow';
import { editionCompilers } from '../scope';
import type { MessageDto, RowRange, RowWhere, StoredRows } from '../types';

type Filter = Record<string, unknown>;

/** How often an archiving write reads the row again after another write moved its version; then it writes anyway. */
const LABEL_WRITE_ATTEMPTS = 3;

/** A row as it leaves: plain, without its label. */
const rowOf = (doc: unknown): MessageDto =>
  withoutLabelFields(toPlain<MessageDto>(doc));

/** A write that archives a label is made only while the row is still at the version that was read. */
const sameLabelVersion = (row: { labelVer?: unknown }): Filter =>
  typeof row.labelVer === 'string'
    ? { labelVer: row.labelVer }
    : { labelVer: { $exists: false } };

type StoredLabelRow = IMessage &
  StoredLabelFields & {
    _id: mongoose.Types.ObjectId;
    sessionId: mongoose.Types.ObjectId;
    orgId: mongoose.Types.ObjectId;
    seq: number;
    runId?: string;
  };

/** The row with its label fields, which no ordinary read selects. */
const readWithLabel = async (
  filter: Filter,
  tx?: Tx,
): Promise<StoredLabelRow | null> =>
  await ChatSessionMessage.findOne(
    filter,
    '+provenance +labelHistory +consentTo',
    {
      session: sessionOf(tx),
      lean: true,
    },
  );

/**
 * Allocate a contiguous block of `n` sequence numbers for a session via an atomic `$inc` on the session's `nextSeq`
 * counter. Race-free by construction (concurrent callers each get a disjoint block from the same counter); the
 * unique `{sessionId, seq}` index on chatSessionMessages is the backstop. Returns the END of the allocated block — the
 * block itself is `[end - n + 1 .. end]`. `seq` is a sort key only: never derive a count, an index, or a page offset
 * from it, and never assume no gaps.
 *
 * The same update takes `n` change stamps from `rev`, one per row, ending at `endRev`, and moves `lastActivityAt`
 * forward, so an append writes the session once.
 */
export const allocateRows = async (
  sessionId: string,
  n: number,
  tx?: Tx,
): Promise<{ endSeq: number; endRev: number }> => {
  const updated = await ChatSession.findOneAndUpdate(
    { _id: sessionId },
    { $inc: { nextSeq: n, rev: n }, $max: { lastActivityAt: Date.now() } },
    {
      returnDocument: 'after',
      projection: { nextSeq: 1, rev: 1 }, // overrides the schema's `select: false` for this one read
      session: sessionOf(tx),
    },
  );
  if (!updated) {
    throw new NotFoundError(
      'Chat session not found while allocating message sequence',
    );
  }
  return { endSeq: updated.nextSeq as number, endRev: updated.rev as number };
};

/**
 * Takes `k` change stamps from the session's `rev` for rows changed in place and returns the first; the block is
 * `[first .. first + k - 1]`. Call it in the same transaction as the row write, before it: then no reader can see the
 * new `rev` without the row.
 */
export const reserveChangeRevs = async (
  sessionId: string,
  k: number,
  tx?: Tx,
): Promise<number> => {
  const updated = await ChatSession.findOneAndUpdate(
    { _id: sessionId },
    { $inc: { rev: k } },
    {
      returnDocument: 'after',
      projection: { rev: 1 },
      session: sessionOf(tx),
    },
  );
  if (!updated) {
    throw new NotFoundError('Chat session not found');
  }
  return (updated.rev as number) - k + 1;
};

/** Appends sealed rows: their `seq` and change stamps first, then the insert (a crash between leaves no row). */
export async function insertRows(
  sessionId: string,
  orgId: string,
  rows: IMessage[],
  tx?: Tx,
): Promise<StoredRows> {
  if (rows.length === 0) return { rows: [], stored: [] };
  const { endSeq, endRev } = await allocateRows(sessionId, rows.length, tx);
  const startSeq = endSeq - rows.length + 1;
  const startRev = endRev - rows.length + 1;
  const toInsert = rows.map((message, i) => ({
    ...message,
    sessionId,
    orgId,
    seq: startSeq + i,
    changeRev: startRev + i,
  }));
  const inserted = await ChatSessionMessage.insertMany(toInsert, {
    ordered: true,
    session: sessionOf(tx),
  });
  return {
    // An insert hands back the documents it built, label included: every caller gets them without it.
    rows: inserted.map(rowOf),
    stored: toInsert.map((row, i) => ({ ...row, _id: inserted[i]?._id })),
  };
}

/**
 * Replaces one row wholesale, keeping its `_id`, `sessionId`, `orgId` and `seq`, with a fresh change stamp taken
 * before it is written. The label of the version it replaces is archived whole into `labelHistory` in the same write,
 * only while the row is still at the version read (then anyway, after a few tries).
 */
export async function replaceRow(
  messageId: string,
  orgId: string,
  next: IMessage,
  tx?: Tx,
): Promise<StoredRows> {
  for (let attempt = 1; ; attempt += 1) {
    const existing = await readWithLabel({ _id: messageId, orgId }, tx);
    if (!existing) {
      return { rows: [], stored: [] };
    }
    const changeRev = await reserveChangeRevs(
      String(existing.sessionId),
      1,
      tx,
    );
    const labelHistory = replacedLabelHistory(existing);
    const replaced = await ChatSessionMessage.findOneAndReplace(
      {
        _id: messageId,
        orgId,
        ...(attempt < LABEL_WRITE_ATTEMPTS && sameLabelVersion(existing)),
      },
      {
        ...next,
        ...(labelHistory && { labelHistory }),
        sessionId: existing.sessionId,
        orgId: existing.orgId,
        seq: existing.seq,
        changeRev,
      },
      {
        returnDocument: 'after',
        session: sessionOf(tx),
        runValidators: true,
      },
    );
    if (replaced) {
      return {
        rows: [rowOf(replaced)],
        stored: [
          {
            ...next,
            ...(labelHistory && { labelHistory }),
            _id: existing._id,
            sessionId: existing.sessionId,
            orgId: existing.orgId,
          },
        ],
      };
    }
    if (attempt >= LABEL_WRITE_ATTEMPTS) return { rows: [], stored: [] };
  }
}

/**
 * Rewrites a stored `user_query` row of the session: only `content`, and `attachments` when given (omitted keeps the
 * stored files). Scoped to the conversation, so an id from anywhere else matches nothing; a fresh change stamp.
 */
export async function rewriteQuestion(
  messageId: string,
  content: string,
  sessionId: string,
  orgId: string,
  tx?: Tx,
  attachments?: unknown[],
): Promise<MessageDto | null> {
  const changeRev = await reserveChangeRevs(sessionId, 1, tx);
  const row = await ChatSessionMessage.findOneAndUpdate(
    {
      _id: messageId,
      orgId,
      sessionId,
      messageType: 'user_query',
      ...NOT_REMOVED,
    },
    {
      $set: { content, changeRev, ...(attachments ? { attachments } : {}) },
    },
    { returnDocument: 'after', session: sessionOf(tx) },
  );
  return row ? rowOf(row) : null;
}

/** The filter of a `RowWhere`: the row, the version read when it names one, and an edition's conditions. */
const rowFilter = (where: RowWhere): Filter => ({
  _id: where.id,
  ...(where.orgId !== undefined && { orgId: where.orgId }),
  ...(where.messageType !== undefined && { messageType: where.messageType }),
  ...(where.sameVersionAs !== undefined &&
    sameLabelVersion(where.sameVersionAs)),
  ...(where.edition !== undefined &&
    editionCompilers<Filter>('mongo').rowCondition(where.edition)),
});

/**
 * Changes some fields of one row of `sessionId` in place and gives it a fresh change stamp. `where` names the row;
 * any other condition in it must still hold. False when no row matched; a removed row never does. `unset` names fields
 * the same write removes.
 */
export async function setRowFields(
  sessionId: string,
  where: RowWhere,
  fields: Record<string, unknown>,
  tx?: Tx,
  unset: readonly string[] = [],
): Promise<boolean> {
  const changeRev = await reserveChangeRevs(sessionId, 1, tx);
  const result = await ChatSessionMessage.updateOne(
    { ...rowFilter(where), sessionId, ...NOT_REMOVED },
    {
      $set: { ...fields, changeRev },
      ...(unset.length > 0 && {
        $unset: Object.fromEntries(unset.map((field) => [field, 1])),
      }),
    },
    { session: sessionOf(tx), runValidators: true },
  );
  return result.matchedCount > 0;
}

/**
 * Removes one row: it stays as an emptied, stamped marker. An answer's label is archived with the time it was
 * retired, and the row gets a new version with no label.
 */
const retireRow = async (
  id: string,
  scope: { sessionId: string; orgId: string },
  emptied: Record<string, unknown>,
  removedAt: Date,
  tx?: Tx,
): Promise<boolean> => {
  for (let attempt = 1; ; attempt += 1) {
    const stored = await readWithLabel(
      {
        _id: id,
        orgId: scope.orgId,
        sessionId: scope.sessionId,
        ...NOT_REMOVED,
      },
      tx,
    );
    if (!stored) return false;
    const labelHistory = archivedLabelHistory(stored, removedAt);
    // A row read without a label is also emptied only while it is still at that version: if another write gave it
    // a label in between, the next attempt reads it again and archives that label.
    const retired = await setRowFields(
      scope.sessionId,
      {
        id,
        orgId: scope.orgId,
        ...(attempt < LABEL_WRITE_ATTEMPTS && { sameVersionAs: stored }),
      },
      labelHistory
        ? { ...emptied, labelVer: newObjectId(), labelHistory }
        : emptied,
      tx,
      labelHistory ? ['provenance'] : [],
    );
    if (retired || attempt >= LABEL_WRITE_ATTEMPTS) return retired;
  }
};

/** Removes rows of one session: each stays as an emptied, stamped marker. How many it removed. */
export async function retireRows(
  messageIds: readonly string[],
  scope: { sessionId: string; orgId: string },
  tx?: Tx,
  removedBy?: string,
): Promise<number> {
  const removedAt = new Date();
  const emptied = {
    removedAt,
    ...(removedBy && { removedBy: new mongoose.Types.ObjectId(removedBy) }),
    content: '',
    tools: [],
    parts: [],
    citations: [],
  };
  let retired = 0;
  for (const id of messageIds) {
    if (await retireRow(id, scope, emptied, removedAt, tx)) {
      retired += 1;
    }
  }
  return retired;
}

/**
 * Records one user's feedback on a message, replacing any entry they gave before, in one atomic update. Not
 * change-stamped: a reader only ever sees their own vote.
 */
export async function putFeedback(
  messageId: string,
  orgId: string,
  feedbackEntry: unknown,
  tx?: Tx,
): Promise<MessageDto | null> {
  // An update pipeline skips schema casting and validation, so the entry gets them here.
  // row-writer-exempt: never saved; built only for its synchronous schema check
  const row = new ChatSessionMessage({ feedback: [feedbackEntry] });
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- a synchronous schema check, without middleware
  const invalid = row.validateSync(['feedback']);
  if (invalid) {
    throw invalid;
  }
  const entry = (
    row.feedback?.[0] as unknown as mongoose.Document
  ).toObject() as IFeedback;
  // row-writer-exempt: a reader only ever sees their own vote, so a feedback write takes no change stamp
  const updated = await ChatSessionMessage.findOneAndUpdate(
    { _id: messageId, orgId },
    [
      {
        $set: {
          feedback: {
            $concatArrays: [
              {
                $filter: {
                  input: { $ifNull: ['$feedback', []] },
                  cond: {
                    $ne: ['$$this.feedbackProvider', entry.feedbackProvider],
                  },
                },
              },
              // Literal, so text that looks like `$field` is stored, never evaluated.
              { $literal: [entry] },
            ],
          },
        },
      },
    ],
    {
      returnDocument: 'after',
      updatePipeline: true,
      session: sessionOf(tx),
    },
  );
  return updated ? rowOf(updated) : null;
}

/**
 * A session's live rows, `seq`-ordered (ascending = chronological), as stored: what a turn's history and every page
 * of a chat read. Removed rows are left out. A zero-row page reads nothing: MongoDB's own `.limit(0)` means no limit.
 */
export async function listLiveRows(
  sessionId: string,
  q: {
    orgId: string;
    skip?: number;
    limit?: number;
    withCitations?: boolean;
    sort?: 1 | -1;
    edition?: unknown;
    /** Also each row's `label`, which no other read returns. */
    withLabels?: boolean;
  },
  tx?: Tx,
): Promise<Array<Record<string, unknown>>> {
  const { orgId, skip = 0, limit, withCitations = false, sort = 1 } = q;
  if (limit !== undefined && limit <= 0) {
    return [];
  }
  let query = ChatSessionMessage.find({
    ...editionRowFilter(q.edition),
    sessionId,
    orgId,
    ...NOT_REMOVED,
  }).sort({ seq: sort });
  if (skip) {
    query = query.skip(skip);
  }
  if (limit !== undefined) {
    query = query.limit(limit);
  }
  if (withCitations) {
    query = query.populate({
      path: 'citations.citationId',
      model: 'citation',
      select: '-__v',
    });
  }
  if (q.withLabels) {
    query = query.select('+label') as typeof query;
  }
  const session = sessionOf(tx);
  if (session) {
    query = query.session(session);
  }
  const rows = await query.lean().exec();
  return rows.map((row) => toPlain<Record<string, unknown>>(row));
}

/** One live row of the session, as stored; null when it is not one. */
export async function findLiveRow(
  sessionId: string,
  messageId: string,
  tx?: Tx,
): Promise<Record<string, unknown> | null> {
  const session = sessionOf(tx);
  const rows = await ChatSessionMessage.find(
    { _id: messageId, sessionId, ...NOT_REMOVED },
    null,
    session ? { session } : undefined,
  ).lean();
  const [row] = rows;
  return row ? toPlain<Record<string, unknown>>(row) : null;
}

/** How many live rows the session has. */
export const countLiveRows = (
  sessionId: string,
  orgId: string,
): Promise<number> =>
  ChatSessionMessage.countDocuments({
    sessionId,
    orgId,
    ...NOT_REMOVED,
  });

/** The citation ids the session's rows carry (a projected read, not the rows). */
export async function listCitationIdsOf(
  sessionId: string,
  tx?: Tx,
): Promise<string[]> {
  const rows = await ChatSessionMessage.find(
    { sessionId },
    { citations: 1 },
    { session: sessionOf(tx) },
  ).lean();
  return rows
    .filter((msg) => msg.citations && msg.citations.length)
    .flatMap((msg) =>
      (msg.citations ?? []).map(
        // A stored reference can hold no citation.
        (citation) =>
          citation.citationId as mongoose.Types.ObjectId | null | undefined,
      ),
    )
    .filter(
      (id): id is mongoose.Types.ObjectId => id !== undefined && id !== null,
    )
    .map(String);
}

/** The live rows of one session in a range, `seq`-ordered, at most `limit`: what a regeneration reads of its turn. */
export async function listLiveRowsIn(
  sessionId: string,
  orgId: string,
  where: RowRange,
  sort: 1 | -1,
  limit: number,
  tx?: Tx,
): Promise<Array<Record<string, unknown>>> {
  const filter: Filter = { sessionId, ...rangeFilter(where), orgId };
  let query = ChatSessionMessage.find(filter).sort({ seq: sort }).limit(limit);
  const session = sessionOf(tx);
  if (session) {
    query = query.session(session);
  }
  const rows = await query.lean().exec();
  return rows.map((row) => toPlain<Record<string, unknown>>(row));
}

/** An edition's conditions on the rows read, compiled by its MongoDB compiler; none when it adds none. */
const editionRowFilter = (edition: unknown): Filter =>
  edition === undefined
    ? {}
    : editionCompilers<Filter>('mongo').rowCondition(edition);

/** The types a range asks for and the one it leaves out, as one condition on `messageType`; none when it names neither. */
const messageTypeFilter = (where: RowRange): Filter => {
  const { messageType, notMessageType } = where;
  if (messageType === undefined && notMessageType === undefined) return {};
  if (notMessageType === undefined && typeof messageType === 'string') {
    return { messageType };
  }
  return {
    messageType: {
      ...(typeof messageType === 'string' && { $eq: messageType }),
      ...(messageType !== undefined &&
        typeof messageType !== 'string' && { $in: [...messageType] }),
      ...(notMessageType !== undefined && { $ne: notMessageType }),
    },
  };
};

/** A range as conditions on a session's rows: the removed ones left out, and only the types it asks for. */
const rangeFilter = (where: RowRange): Filter => ({
  ...editionRowFilter(where.edition),
  ...(where.orgId !== undefined && { orgId: where.orgId }),
  ...(where.seq !== undefined && { seq: { ...where.seq } }),
  ...NOT_REMOVED,
  ...messageTypeFilter(where),
});

export async function findLiveRowIn(
  sessionId: string,
  messageId: string,
  where: RowRange,
  tx?: Tx,
): Promise<Record<string, unknown> | null> {
  const session = sessionOf(tx);
  const row = await ChatSessionMessage.findOne(
    { _id: messageId, sessionId, ...rangeFilter(where) },
    undefined,
    session ? { session } : undefined,
  ).lean();
  return row ? toPlain<Record<string, unknown>>(row) : null;
}

export async function countLiveRowsIn(
  sessionId: string,
  where: RowRange,
  tx?: Tx,
): Promise<number> {
  const query = ChatSessionMessage.countDocuments({
    sessionId,
    ...rangeFilter(where),
  });
  const session = sessionOf(tx);
  return session ? query.session(session) : query;
}

export async function listLiveMarkerContents(
  sessionId: string,
  where: RowRange,
): Promise<string[]> {
  const withMarkers = await ChatSessionMessage.find(
    {
      sessionId,
      ...rangeFilter(where),
      content: { $regex: '::artifact\\[' },
      // The owner's own turns only: a collaborator's artifacts are never copied (SS2).
      senderId: null,
    },
    { content: 1 },
  ).lean();
  return withMarkers.map((row) => {
    const { content } = row as { content?: unknown };
    return typeof content === 'string' ? content : '';
  });
}

export async function listRowsToCopy(
  sessionId: string,
  where: RowRange,
  limit: number,
  tx?: Tx,
): Promise<Array<Record<string, unknown>>> {
  const session = sessionOf(tx);
  const batch = await ChatSessionMessage.find(
    { sessionId, ...rangeFilter(where) },
    undefined,
    session ? { session } : undefined,
  )
    .select('+provenance +labelHistory')
    .sort({ seq: 1 })
    .limit(limit)
    .lean();
  return batch.map((row) => toPlain<Record<string, unknown>>(row));
}

/** The live rows of several sessions of the org in one read, `seq`-ordered: one page of an archive list. */
export async function listLiveRowsOfSessions(
  sessionIds: readonly string[],
  orgId: string,
): Promise<Array<Record<string, unknown>>> {
  const rows = await ChatSessionMessage.find({
    sessionId: { $in: [...sessionIds] },
    orgId,
    ...NOT_REMOVED,
  })
    .sort({ seq: 1 })
    .lean()
    .exec();
  return rows.map((row) => toPlain<Record<string, unknown>>(row));
}

/** The live rows of a session before a place in it, oldest first: the history a turn is answered from. */
export async function listLiveRowsBefore(
  sessionId: string,
  seq: number,
  tx?: Tx,
  opts: { withLabels?: boolean } = {},
): Promise<Array<Record<string, unknown>>> {
  let query = ChatSessionMessage.find({
    sessionId,
    seq: { $lt: seq },
    ...NOT_REMOVED,
  }).sort({ seq: 1 });
  if (opts.withLabels) {
    query = query.select('+label') as typeof query;
  }
  const session = sessionOf(tx);
  if (session) {
    query = query.session(session);
  }
  const rows = await query.lean().exec();
  return rows.map((row) => toPlain<Record<string, unknown>>(row));
}
