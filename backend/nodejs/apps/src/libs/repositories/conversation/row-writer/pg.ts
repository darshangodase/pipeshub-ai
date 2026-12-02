/**
 * The row writer on PostgreSQL, write for write what `row-writer/mongo.ts` does on the document store: every write of a
 * chat's message rows takes a change stamp from its session's `rev`, one per row, so a reader holding a `rev` can ask
 * for exactly the rows changed after it. The rows come sealed (`sealAnswerForStorage`) from the caller and are written
 * as given; what leaves never carries a label.
 *
 * A write that also changes the session takes the session's row first and the message's second, like every other
 * statement here, so two writers of one chat never wait on each other in opposite orders.
 */
import type { Tx as PgKernelTx } from '../../../db';
import {
  archivedLabelHistory,
  replacedLabelHistory,
  type StoredLabelFields,
} from '../../../../modules/enterprise_search/services/conversation/privacy/label';
import type { IMessage } from '../../../../modules/enterprise_search/types/conversation.interfaces';
import { NotFoundError } from '../../errors';
import {
  Params,
  assertOrg,
  fill,
  inUnit,
  newObjectId,
  oidOf,
  oidsOf,
} from '../../pg-util';
import { stripNul } from '../../strip-nul';
import type { Tx } from '../../uow';
import { citationDocs, citationIdsOf } from '../pg-citations';
import {
  HARNESS_MESSAGE_FIELDS,
  shapeHarnessFields,
  shapeUnavailableTool,
} from '../pg-schema';
import { extOfNewRow, isExtensionField } from '../../extension-fields';
import { extAfter, NO_EXT_WRITE } from '../../pg-ext';
import {
  consentOf,
  messageDto,
  storedAttachments,
  storedFeedback,
  storedMessage,
  type MessageSqlRow,
} from '../pg-rows';
import { SQL } from '../pg-sql';
import { editionCompilers } from '../scope';
import type { PgFragment } from '../scoped/pg';
import type {
  MessageDto,
  NewMessage,
  RowRange,
  RowWhere,
  StoredRows,
} from '../types';

type Row = Record<string, unknown>;

const NO_ROWS: StoredRows = { rows: [], stored: [] };

/** The columns a row is written with, beside its place (org, session, seq, id) and change stamp, and their casts. */
const ROW_SPEC: ReadonlyArray<readonly [string, string]> = [
  ['message_type', ''],
  ['content', ''],
  ['content_format', ''],
  ['status', ''],
  ['confidence', ''],
  ['citations', '::jsonb'],
  ['follow_up_questions', '::jsonb'],
  ['feedback', '::jsonb'],
  ['metadata', '::jsonb'],
  ['model_info', '::jsonb'],
  ['applied_filters', '::jsonb'],
  ['attachments', '::jsonb'],
  ['reference_data', '::jsonb'],
  ['tools', '::jsonb'],
  ['reasoning', '::jsonb'],
  ['parts', '::jsonb'],
  ['created_at', '::timestamptz'],
  ['updated_at', '::timestamptz'],
  ['label_ver', ''],
  ['provenance', '::jsonb'],
  ['label_history', '::jsonb'],
  ['consent', '::jsonb'],
  ['consent_to', '::jsonb'],
  ['share_requests', '::jsonb'],
  ['removed_at', '::timestamptz'],
  ['removed_by', '::text'],
  ['author_user_id', '::text'],
  ['requested_by', '::text'],
  ['in_reply_to', '::text'],
  // The agent harness's fields: a collaborator's turn's sender, the answer's label, and the rest (the run, an error's
  // code, ...) as one object (`shapeHarnessFields`).
  ['sender_id', '::text'],
  ['label', '::jsonb'],
  ['harness', '::jsonb'],
  ['answer_match_type', ''],
  ['unavailable_tools', '::jsonb'],
  ['ext', '::jsonb'],
];

export const ROW_COLUMNS = ROW_SPEC.map(([col]) => col).join(', ');
/** The placeholders of `ROW_SPEC`'s values, the first one `$first`. */
export const rowPlaceholders = (first: number): string =>
  ROW_SPEC.map(([, cast], i) => '$' + String(first + i) + cast).join(', ');
/** `ROW_SPEC`'s columns set to its values, the first one `$first`. */
export const rowAssignments = (first: number): string =>
  ROW_SPEC.map(
    ([col, cast], i) => col + ' = $' + String(first + i) + cast,
  ).join(', ');

/** An id as stored; a malformed one is kept as given, for the column's own check to refuse. */
const idOrNull = (v: unknown): string | null =>
  v === undefined || v === null
    ? null
    : (oidOf(v) ?? (typeof v === 'string' ? v : ''));
const jsonOrNull = (v: unknown): string | null =>
  v === undefined || v === null ? null : JSON.stringify(v);

/** A row's `ROW_SPEC` values: the shapes the document schema kept, ids as stored, its label written as given. */
export function rowValues(raw: IMessage, now: Date): unknown[] {
  const m = stripNul(raw, 'conversation', 'message');
  const s = storedMessage(m as unknown as NewMessage);
  return [
    m.messageType,
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- callers can omit the text; the document schema defaulted it to ''
    m.content ?? '',
    m.contentFormat ?? 'MARKDOWN',
    m.status ?? null,
    m.confidence ?? null,
    JSON.stringify(s.citations),
    JSON.stringify(s.followUpQuestions),
    JSON.stringify(s.feedback),
    s.metadata ? JSON.stringify(s.metadata) : null,
    JSON.stringify(s.modelInfo),
    JSON.stringify(s.appliedFilters),
    JSON.stringify(s.attachments),
    JSON.stringify(s.referenceData),
    JSON.stringify(s.tools),
    JSON.stringify(s.reasoning),
    JSON.stringify(s.parts),
    m.createdAt ?? now,
    m.updatedAt ?? now,
    m.labelVer ?? null,
    jsonOrNull(m.provenance),
    JSON.stringify(m.labelHistory ?? []),
    jsonOrNull(m.consent),
    JSON.stringify(m.consentTo ?? []),
    JSON.stringify(m.shareRequests ?? []),
    (m as { removedAt?: Date }).removedAt ?? null,
    idOrNull((m as { removedBy?: unknown }).removedBy),
    idOrNull(m.authorUserId),
    idOrNull(m.requestedBy),
    idOrNull(m.inReplyTo),
    s.senderId !== null ? (oidOf(s.senderId) ?? s.senderId) : null,
    jsonOrNull(s.label),
    jsonOrNull(s.harness),
    m.answerMatchType ?? null,
    m.unavailableTools
      ? JSON.stringify(m.unavailableTools.map(shapeUnavailableTool))
      : null,
    JSON.stringify(
      extOfNewRow('message', m as unknown as Record<string, unknown>),
    ),
  ];
}

const rowOf = (r: MessageSqlRow, orgId: string): MessageDto =>
  messageDto(r, orgId).dto;
/** An inserted row, hidden fields included, as the document store's insert hands back the documents it built. */
const insertedRowOf = (r: MessageSqlRow, orgId: string): MessageDto =>
  messageDto(r, orgId, undefined, { allHidden: true }).dto;
const storedRowOf = (r: MessageSqlRow, orgId: string): Row =>
  messageDto(r, orgId).dto as unknown as Row;

// ---- change stamps

const ALLOCATE_ROWS = `/* pipeshub:conversation.allocate_rows */ UPDATE conversation.chat_sessions s
  SET next_seq = s.next_seq + $3, rev = s.rev + $3, last_activity_at = GREATEST(s.last_activity_at, $4), updated_at = $4
  WHERE s.org_id = $1 AND s.id = $2::text RETURNING s.next_seq, s.rev`;
const RESERVE_REVS = `/* pipeshub:conversation.reserve_change_revs */ UPDATE conversation.chat_sessions s SET rev = s.rev + $3, updated_at = $4
  WHERE s.org_id = $1 AND s.id = $2::text RETURNING s.rev`;

/**
 * A block of `n` places in the session and `n` change stamps, in one write of its row, which also moves
 * `lastActivityAt` forward. The ends of both blocks.
 */
async function allocate(
  k: PgKernelTx,
  sessionId: string,
  n: number,
): Promise<{ endSeq: number; endRev: number }> {
  const { rows } = await k.query<{ next_seq: number; rev: number }>(
    ALLOCATE_ROWS,
    [k.orgId, sessionId, n, new Date()],
  );
  if (!rows[0])
    throw new NotFoundError(
      'Chat session not found while allocating message sequence',
    );
  return { endSeq: rows[0].next_seq, endRev: rows[0].rev };
}

/** `n` change stamps for rows changed in place, taken before the row write in the same unit; the first of the block. */
export async function reserveRevs(
  k: PgKernelTx,
  sessionId: string,
  n: number,
): Promise<number> {
  const { rows } = await k.query<{ rev: number }>(RESERVE_REVS, [
    k.orgId,
    sessionId,
    n,
    new Date(),
  ]);
  if (!rows[0]) throw new NotFoundError('Chat session not found');
  return rows[0].rev - n + 1;
}

export function allocateRows(
  sessionId: string,
  n: number,
  tx?: Tx,
): Promise<{ endSeq: number; endRev: number }> {
  const sid = oidOf(sessionId);
  if (!sid)
    return Promise.reject(
      new NotFoundError(
        'Chat session not found while allocating message sequence',
      ),
    );
  return inUnit(tx, { write: true }, (k) => allocate(k, sid, n));
}

export function reserveChangeRevs(
  sessionId: string,
  n: number,
  tx?: Tx,
): Promise<number> {
  const sid = oidOf(sessionId);
  if (!sid) return Promise.reject(new NotFoundError('Chat session not found'));
  return inUnit(tx, { write: true }, (k) => reserveRevs(k, sid, n));
}

// ---- writes

const INSERT_ROW = SQL(
  `/* pipeshub:conversation.insert_row */ INSERT INTO conversation.chat_messages AS m
    (org_id, session_id, seq, id, change_rev, @{RC}) VALUES ($1, $2, $3, $4, $5, @{RV}) RETURNING @{M}`,
  { RC: ROW_COLUMNS, RV: rowPlaceholders(6) },
);

/** Appends sealed rows: their places and change stamps first, then the rows, in one unit. */
export function insertRows(
  sessionId: string,
  orgId: string,
  rows: IMessage[],
  tx?: Tx,
): Promise<StoredRows> {
  if (rows.length === 0) return Promise.resolve(NO_ROWS);
  const sid = oidOf(sessionId);
  if (!sid)
    return Promise.reject(
      new NotFoundError(
        'Chat session not found while allocating message sequence',
      ),
    );
  return inUnit(tx, { write: true }, async (k) => {
    assertOrg(k, orgId);
    const { endSeq, endRev } = await allocate(k, sid, rows.length);
    const startSeq = endSeq - rows.length + 1;
    const startRev = endRev - rows.length + 1;
    const out: StoredRows = { rows: [], stored: [] };
    for (const [i, row] of rows.entries()) {
      const id = oidOf((row as { _id?: unknown })._id) ?? newObjectId();
      const { rows: written } = await k.query<MessageSqlRow>(INSERT_ROW, [
        k.orgId,
        sid,
        startSeq + i,
        id,
        startRev + i,
        ...rowValues(row, new Date()),
      ]);
      out.rows.push(insertedRowOf(written[0] as MessageSqlRow, k.orgId));
      out.stored.push({
        ...row,
        sessionId,
        orgId,
        seq: startSeq + i,
        changeRev: startRev + i,
        _id: id,
      });
    }
    return out;
  });
}

/** What a label archive is made from, as the row's columns hold it. */
export interface LabelSqlRow {
  id: string;
  session_id: string;
  message_type: string;
  label_ver: string | null;
  run_id: string | null;
  provenance: unknown;
  label_history: unknown[];
  consent: Row | null;
  consent_to: unknown[];
}

export const LABEL_COLS =
  "m.id, m.session_id, m.message_type, m.label_ver, m.harness ->> 'runId' AS run_id, m.provenance, m.label_history, m.consent, m.consent_to";

/** A row's label fields as the document store reads them: a list it never wrote is absent, and so is who a share covers unless it is with people. */
export const labelFieldsOf = (r: LabelSqlRow): StoredLabelFields => {
  const consent = consentOf(r.consent);
  return {
    messageType: r.message_type,
    ...(r.label_ver !== null && { labelVer: r.label_ver }),
    ...(r.run_id !== null && { runId: r.run_id }),
    ...(r.provenance !== null && { provenance: r.provenance }),
    ...(r.label_history.length > 0 && { labelHistory: r.label_history }),
    ...(consent !== undefined && { consent }),
    ...(consent?.scope === 'people' && { consentTo: r.consent_to }),
  };
};

const PEEK_ROW = `/* pipeshub:conversation.peek_row */ SELECT m.session_id FROM conversation.chat_messages m
  WHERE m.org_id = $1 AND m.id = $2::text`;
const LOCK_ROW = SQL(
  `/* pipeshub:conversation.lock_row */ SELECT @{L} FROM conversation.chat_messages m WHERE m.org_id = $1 AND m.id = $2::text FOR UPDATE`,
  { L: LABEL_COLS },
);
const REPLACE_ROW = SQL(
  `/* pipeshub:conversation.replace_row */ UPDATE conversation.chat_messages m SET (change_rev, @{RC}) = ($3, @{RV})
    WHERE m.org_id = $1 AND m.id = $2::text RETURNING @{M}`,
  { RC: ROW_COLUMNS, RV: rowPlaceholders(4) },
);

/**
 * Replaces one row wholesale, keeping its id, session, org and place, with a fresh change stamp taken before it is
 * written. The label of the version it replaces is archived whole into `labelHistory` in the same write; the row is
 * locked while it is read, so the version archived is the one replaced.
 */
export function replaceRow(
  messageId: string,
  orgId: string,
  next: IMessage,
  tx?: Tx,
): Promise<StoredRows> {
  const mid = oidOf(messageId);
  if (!mid) return Promise.resolve(NO_ROWS);
  return inUnit(tx, { write: true }, async (k) => {
    assertOrg(k, orgId);
    const sessionId = (
      await k.query<{ session_id: string }>(PEEK_ROW, [k.orgId, mid])
    ).rows[0]?.session_id;
    if (!sessionId) return NO_ROWS;
    const changeRev = await reserveRevs(k, sessionId, 1);
    const current = (await k.query<LabelSqlRow>(LOCK_ROW, [k.orgId, mid]))
      .rows[0];
    if (!current) return NO_ROWS;
    const labelHistory = replacedLabelHistory(labelFieldsOf(current));
    const written: IMessage = { ...next, labelHistory };
    const { rows } = await k.query<MessageSqlRow>(REPLACE_ROW, [
      k.orgId,
      mid,
      changeRev,
      ...rowValues(written, new Date()),
    ]);
    if (!rows[0]) return NO_ROWS;
    return {
      rows: [rowOf(rows[0], k.orgId)],
      stored: [
        {
          ...next,
          ...(labelHistory && { labelHistory }),
          _id: mid,
          sessionId: current.session_id,
          orgId: k.orgId,
        },
      ],
    };
  });
}

const REWRITE_QUESTION =
  SQL(`/* pipeshub:conversation.rewrite_question */ UPDATE conversation.chat_messages m SET content = $4,
    attachments = COALESCE($5::jsonb, m.attachments), change_rev = $6, updated_at = $7
  WHERE m.org_id = $1 AND m.id = $2::text AND m.session_id = $3::text AND m.message_type = 'user_query' AND m.removed_at IS NULL
  RETURNING @{M}`);

/**
 * Rewrites a live `user_query` row of the session: its text, and its files when given (omitted keeps the stored
 * ones). Scoped to the conversation, so an id from anywhere else matches nothing; a fresh change stamp.
 */
export function rewriteQuestion(
  messageId: string,
  content: string,
  sessionId: string,
  orgId: string,
  tx?: Tx,
  attachments?: unknown[],
): Promise<MessageDto | null> {
  const sid = oidOf(sessionId);
  if (!sid) return Promise.resolve(null);
  return inUnit(tx, { write: true }, async (k) => {
    assertOrg(k, orgId);
    const changeRev = await reserveRevs(k, sid, 1);
    const mid = oidOf(messageId);
    if (!mid) return null;
    const { rows } = await k.query<MessageSqlRow>(REWRITE_QUESTION, [
      k.orgId,
      mid,
      sid,
      stripNul(content, 'conversation', 'message'),
      attachments
        ? JSON.stringify(
            stripNul(storedAttachments(attachments), 'conversation', 'message'),
          )
        : null,
      changeRev,
      new Date(),
    ]);
    return rows[0] ? rowOf(rows[0], k.orgId) : null;
  });
}

type FieldKind = 'text' | 'json' | 'shaped' | 'time' | 'id';

/** The row fields a write may name, by column. A field this store does not keep is refused, never dropped. */
const FIELD_COLUMNS: Record<string, { col: string; kind: FieldKind }> = {
  messageType: { col: 'message_type', kind: 'text' },
  content: { col: 'content', kind: 'text' },
  contentFormat: { col: 'content_format', kind: 'text' },
  status: { col: 'status', kind: 'text' },
  confidence: { col: 'confidence', kind: 'text' },
  citations: { col: 'citations', kind: 'shaped' },
  followUpQuestions: { col: 'follow_up_questions', kind: 'shaped' },
  feedback: { col: 'feedback', kind: 'shaped' },
  metadata: { col: 'metadata', kind: 'shaped' },
  modelInfo: { col: 'model_info', kind: 'shaped' },
  appliedFilters: { col: 'applied_filters', kind: 'shaped' },
  attachments: { col: 'attachments', kind: 'shaped' },
  referenceData: { col: 'reference_data', kind: 'shaped' },
  tools: { col: 'tools', kind: 'shaped' },
  reasoning: { col: 'reasoning', kind: 'shaped' },
  parts: { col: 'parts', kind: 'shaped' },
  labelVer: { col: 'label_ver', kind: 'text' },
  provenance: { col: 'provenance', kind: 'json' },
  labelHistory: { col: 'label_history', kind: 'json' },
  consent: { col: 'consent', kind: 'json' },
  consentTo: { col: 'consent_to', kind: 'json' },
  shareRequests: { col: 'share_requests', kind: 'json' },
  removedAt: { col: 'removed_at', kind: 'time' },
  removedBy: { col: 'removed_by', kind: 'id' },
  authorUserId: { col: 'author_user_id', kind: 'id' },
  requestedBy: { col: 'requested_by', kind: 'id' },
  inReplyTo: { col: 'in_reply_to', kind: 'id' },
  senderId: { col: 'sender_id', kind: 'id' },
  label: { col: 'label', kind: 'json' },
  answerMatchType: { col: 'answer_match_type', kind: 'text' },
  unavailableTools: { col: 'unavailable_tools', kind: 'json' },
};

const fieldColumn = (field: string): { col: string; kind: FieldKind } => {
  const spec = FIELD_COLUMNS[field];
  if (!spec)
    throw new Error(
      `The message field ${field} is not kept on the PostgreSQL document store`,
    );
  return spec;
};

/** Whether a written field (or dotted path) is one a build's schema adds, kept in `ext`. */
const inExt = (field: string): boolean =>
  !(field in FIELD_COLUMNS) &&
  !HARNESS_MESSAGE_FIELDS.has(field) &&
  isExtensionField('message', field.split('.')[0] as string);

/** Whether a written field is one of the agent harness's, kept in the `harness` column (`shapeHarnessFields`). */
const inHarness = (field: string): boolean => HARNESS_MESSAGE_FIELDS.has(field);

/** The `harness` column after a write: its keys `unset` removed, then `set` merged in, as the schema shapes them. */
function harnessAfter(
  set: Row,
  unset: readonly string[],
  p: Params,
): string | undefined {
  const shaped = Object.keys(set).length > 0 ? shapeHarnessFields(set) : null;
  // A field set to a value the schema keeps nothing of (an empty object) reads as removed, as on the document store.
  const gone = [
    ...unset,
    ...Object.keys(set).filter((f) => !shaped || !(f in shaped)),
  ];
  if (!shaped && gone.length === 0) return undefined;
  let expr = `COALESCE(m.harness, '{}'::jsonb)`;
  if (gone.length > 0) expr = `(${expr} - ${p.add(gone)}::text[])`;
  if (shaped) expr = `${expr} || ${p.add(JSON.stringify(shaped))}::jsonb`;
  return `NULLIF(${expr}, '{}'::jsonb)`;
}

/** The `SET` items of a field write; a removed field takes its column's default. */
function fieldSet(fields: Row, unset: readonly string[], p: Params): string[] {
  const set: string[] = [];
  const ext = NO_EXT_WRITE();
  const harnessSet: Row = {};
  const harnessUnset: string[] = [];
  for (const [field, raw] of Object.entries(fields)) {
    // The document store drops a field set to undefined from the update.
    if (raw === undefined) continue;
    if (inHarness(field)) {
      const v = stripNul(raw, 'conversation', 'message');
      if (v === null) harnessUnset.push(field);
      else harnessSet[field] = v;
      continue;
    }
    if (inExt(field)) {
      ext.set.push([field, stripNul(raw, 'conversation', 'message')]);
      continue;
    }
    const { col, kind } = fieldColumn(field);
    const v = stripNul(raw, 'conversation', 'message');
    if (v === null) {
      set.push(`${col} = NULL`);
      continue;
    }
    switch (kind) {
      case 'text':
        set.push(`${col} = ${p.add(v)}`);
        break;
      case 'time':
        set.push(
          `${col} = ${p.add(v instanceof Date ? v : new Date(v as string | number))}`,
        );
        break;
      case 'id':
        set.push(`${col} = ${p.add(idOrNull(v))}::text`);
        break;
      case 'shaped': {
        const shaped = (
          storedMessage({
            messageType: 'system',
            content: '',
            [field]: v,
          } as unknown as NewMessage) as unknown as Row
        )[field];
        set.push(`${col} = ${p.add(jsonOrNull(shaped))}::jsonb`);
        break;
      }
      case 'json':
        set.push(
          `${col} = ${p.add(JSON.stringify(field === 'unavailableTools' && Array.isArray(v) ? v.map(shapeUnavailableTool) : v))}::jsonb`,
        );
    }
  }
  for (const field of unset) {
    if (inHarness(field)) harnessUnset.push(field);
    else if (inExt(field)) ext.unset.push(field);
    else set.push(`${fieldColumn(field).col} = DEFAULT`);
  }
  const harness = harnessAfter(harnessSet, harnessUnset, p);
  if (harness !== undefined) set.push(`harness = ${harness}`);
  const after = extAfter('m.ext', ext, p);
  if (after !== undefined) set.push(`ext = ${after}`);
  return set;
}

const SET_ROW_FIELDS = `/* pipeshub:conversation.set_row_fields */ UPDATE conversation.chat_messages m
  SET @{SET} change_rev = @{REV}, updated_at = @{NOW}
  WHERE m.org_id = $1 AND m.id = $2::text AND m.session_id = $3::text AND m.removed_at IS NULL AND @{COND}`;

/** Writes the fields of one live row of the session with the stamp given, while `where` still holds of it. */
async function writeFields(
  k: PgKernelTx,
  sessionId: string,
  where: RowWhere,
  fields: Row,
  changeRev: number,
  unset: readonly string[],
): Promise<boolean> {
  const p = new Params();
  p.add(k.orgId);
  p.add(oidOf(where.id) ?? '');
  p.add(sessionId);
  const set = fieldSet(fields, unset, p);
  const conds: string[] = [];
  if (where.messageType !== undefined)
    conds.push(`m.message_type = ${p.add(where.messageType)}`);
  if (where.sameVersionAs !== undefined) {
    const ver = where.sameVersionAs.labelVer;
    conds.push(
      typeof ver === 'string'
        ? `m.label_ver = ${p.add(ver)}`
        : 'm.label_ver IS NULL',
    );
  }
  if (where.edition !== undefined) conds.push(editionRowSql(where.edition, p));
  const text = fill(SET_ROW_FIELDS, {
    SET: set.map((c) => `${c},`).join(' '),
    REV: p.add(changeRev),
    NOW: p.add(new Date()),
    COND: conds.length ? conds.join(' AND ') : 'TRUE',
  });
  const r = await k.query(text, p.values);
  return (r.rowCount ?? 0) > 0;
}

/**
 * Changes some fields of one live row of `sessionId` in place with a fresh change stamp (taken first, as on the
 * document store). False when no row matched; `unset` names fields the same write removes.
 */
export function setRowFields(
  sessionId: string,
  where: RowWhere,
  fields: Record<string, unknown>,
  tx?: Tx,
  unset: readonly string[] = [],
): Promise<boolean> {
  const sid = oidOf(sessionId);
  if (!sid) return Promise.resolve(false);
  return inUnit(tx, { write: true }, async (k) => {
    if (where.orgId !== undefined) assertOrg(k, where.orgId);
    const changeRev = await reserveRevs(k, sid, 1);
    return writeFields(k, sid, where, fields, changeRev, unset);
  });
}

const PEEK_LIVE_ROW = `/* pipeshub:conversation.peek_live_row */ SELECT m.id FROM conversation.chat_messages m
  WHERE m.org_id = $1 AND m.id = $2::text AND m.session_id = $3::text AND m.removed_at IS NULL`;
const LOCK_LIVE_ROW = SQL(
  `/* pipeshub:conversation.lock_live_row */ SELECT @{L} FROM conversation.chat_messages m
    WHERE m.org_id = $1 AND m.id = $2::text AND m.session_id = $3::text AND m.removed_at IS NULL FOR UPDATE`,
  { L: LABEL_COLS },
);

/**
 * Removes one row: it stays as an emptied, stamped marker. An answer's label is archived with the time it was
 * retired, and the row gets a new version with no label.
 */
function retireRow(
  id: string,
  scope: { sessionId: string; orgId: string },
  emptied: Row,
  removedAt: Date,
  tx?: Tx,
): Promise<boolean> {
  const sid = oidOf(scope.sessionId);
  const mid = oidOf(id);
  if (!sid || !mid) return Promise.resolve(false);
  return inUnit(tx, { write: true }, async (k) => {
    assertOrg(k, scope.orgId);
    if (!(await k.query(PEEK_LIVE_ROW, [k.orgId, mid, sid])).rows[0])
      return false;
    const changeRev = await reserveRevs(k, sid, 1);
    const current = (
      await k.query<LabelSqlRow>(LOCK_LIVE_ROW, [k.orgId, mid, sid])
    ).rows[0];
    if (!current) return false;
    const labelHistory = archivedLabelHistory(
      labelFieldsOf(current),
      removedAt,
    );
    return labelHistory
      ? writeFields(
          k,
          sid,
          { id: mid },
          { ...emptied, labelVer: newObjectId(), labelHistory },
          changeRev,
          ['provenance'],
        )
      : writeFields(k, sid, { id: mid }, emptied, changeRev, []);
  });
}

/** Removes rows of one session: each stays as an emptied, stamped marker. How many it removed. */
export async function retireRows(
  messageIds: readonly string[],
  scope: { sessionId: string; orgId: string },
  tx?: Tx,
  removedBy?: string,
): Promise<number> {
  const removedAt = new Date();
  const emptied: Row = {
    removedAt,
    ...(removedBy && { removedBy }),
    content: '',
    tools: [],
    parts: [],
    citations: [],
  };
  let retired = 0;
  for (const id of messageIds) {
    if (await retireRow(id, scope, emptied, removedAt, tx)) retired += 1;
  }
  return retired;
}

const PUT_FEEDBACK =
  SQL(`/* pipeshub:conversation.put_feedback */ UPDATE conversation.chat_messages m SET
    feedback = COALESCE((SELECT jsonb_agg(x.f ORDER BY x.i) FROM jsonb_array_elements(m.feedback) WITH ORDINALITY AS x(f, i)
      WHERE (x.f -> 'feedbackProvider') IS DISTINCT FROM ($3::jsonb -> 'feedbackProvider')), '[]'::jsonb) || jsonb_build_array($3::jsonb),
    updated_at = $4
  WHERE m.org_id = $1 AND m.id = $2::text RETURNING @{M}`);

/**
 * Records one user's feedback on a message, replacing any entry they gave before, in one statement. Not
 * change-stamped: a reader only ever sees their own vote.
 */
export function putFeedback(
  messageId: string,
  orgId: string,
  feedbackEntry: unknown,
  tx?: Tx,
): Promise<MessageDto | null> {
  const mid = oidOf(messageId);
  if (!mid) return Promise.resolve(null);
  return inUnit(tx, { write: true }, async (k) => {
    assertOrg(k, orgId);
    const entry = storedFeedback(
      stripNul(feedbackEntry, 'conversation', 'feedback') as Row,
    );
    const { rows } = await k.query<MessageSqlRow>(PUT_FEEDBACK, [
      k.orgId,
      mid,
      JSON.stringify(entry),
      new Date(),
    ]);
    return rows[0] ? rowOf(rows[0], k.orgId) : null;
  });
}

// ---- reads of live rows (a removed row is a marker every read skips)

const LIVE_ROWS = {
  asc: SQL(`/* pipeshub:conversation.live_rows */ SELECT @{M}@{LABEL} FROM conversation.chat_messages m
    WHERE m.org_id = $1 AND m.session_id = $2::text AND m.removed_at IS NULL AND @{WHERE} ORDER BY m.seq OFFSET $3 LIMIT $4`),
  desc: SQL(`/* pipeshub:conversation.live_rows_desc */ SELECT @{M}@{LABEL} FROM conversation.chat_messages m
    WHERE m.org_id = $1 AND m.session_id = $2::text AND m.removed_at IS NULL AND @{WHERE} ORDER BY m.seq DESC OFFSET $3 LIMIT $4`),
};

/**
 * An edition's conditions on the rows read, compiled by its PostgreSQL compiler; none when it adds none. Grouped, as it
 * joins other conditions with AND and may hold an OR of its own.
 */
const editionRowSql = (edition: unknown, p: Params): string =>
  edition === undefined
    ? 'TRUE'
    : `(${editionCompilers<PgFragment>('postgres').rowCondition(edition)(p)})`;

/** A session's live rows, `seq`-ordered, as stored (citations populated when asked). A zero-row page reads nothing. */
export function listLiveRows(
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
): Promise<Row[]> {
  const { orgId, skip = 0, limit, withCitations = false, sort = 1 } = q;
  if (limit !== undefined && limit <= 0) return Promise.resolve([]);
  const sid = oidOf(sessionId);
  if (!sid) return Promise.resolve([]);
  return inUnit(tx, { write: false }, async (k) => {
    assertOrg(k, orgId);
    const p = new Params();
    p.add(k.orgId);
    p.add(sid);
    p.add(skip);
    p.add(limit ?? null);
    const { rows } = await k.query<MessageSqlRow>(
      fill(sort === 1 ? LIVE_ROWS.asc : LIVE_ROWS.desc, {
        WHERE: editionRowSql(q.edition, p),
        LABEL: q.withLabels === true ? ', m.label' : '',
      }),
      p.values,
    );
    const docs = withCitations
      ? await citationDocs(k, citationIdsOf(rows))
      : undefined;
    return rows.map((r) => messageDto(r, k.orgId, docs).dto as unknown as Row);
  });
}

const LIVE_ROW =
  SQL(`/* pipeshub:conversation.live_row */ SELECT @{M} FROM conversation.chat_messages m
  WHERE m.org_id = $1 AND m.id = $2::text AND m.session_id = $3::text AND m.removed_at IS NULL`);

/** One live row of the session, as stored; null when it is not one. */
export function findLiveRow(
  sessionId: string,
  messageId: string,
  tx?: Tx,
): Promise<Row | null> {
  const sid = oidOf(sessionId);
  const mid = oidOf(messageId);
  if (!sid || !mid) return Promise.resolve(null);
  return inUnit(tx, { write: false }, async (k) => {
    const { rows } = await k.query<MessageSqlRow>(LIVE_ROW, [
      k.orgId,
      mid,
      sid,
    ]);
    return rows[0] ? storedRowOf(rows[0], k.orgId) : null;
  });
}

const COUNT_LIVE_ROWS = `/* pipeshub:conversation.count_live_rows */ SELECT count(*)::int AS n FROM conversation.chat_messages m
  WHERE m.org_id = $1 AND m.session_id = $2::text AND m.removed_at IS NULL`;

/** How many live rows the session has. */
export function countLiveRows(
  sessionId: string,
  orgId: string,
): Promise<number> {
  const sid = oidOf(sessionId);
  if (!sid) return Promise.resolve(0);
  return inUnit(undefined, { write: false }, async (k) => {
    assertOrg(k, orgId);
    const { rows } = await k.query<{ n: number }>(COUNT_LIVE_ROWS, [
      k.orgId,
      sid,
    ]);
    return rows[0]?.n ?? 0;
  });
}

const CITATION_REFS = `/* pipeshub:conversation.citation_ids_of */ SELECT m.citations FROM conversation.chat_messages m
  WHERE m.org_id = $1 AND m.session_id = $2::text`;

/** The citation ids the session's rows carry (a removed row's too). */
export function listCitationIdsOf(
  sessionId: string,
  tx?: Tx,
): Promise<string[]> {
  const sid = oidOf(sessionId);
  if (!sid) return Promise.resolve([]);
  return inUnit(tx, { write: false }, async (k) => {
    const { rows } = await k.query<Pick<MessageSqlRow, 'citations'>>(
      CITATION_REFS,
      [k.orgId, sid],
    );
    return citationIdsOf(rows).filter((id) => id !== '');
  });
}

/** The `seq` bounds of a range. */
function seqSql(seq: RowRange['seq'], p: Params): string[] {
  if (seq === undefined) return [];
  const out: string[] = [];
  if (seq.$lt !== undefined) out.push(`m.seq < ${p.add(seq.$lt)}`);
  if (seq.$lte !== undefined) out.push(`m.seq <= ${p.add(seq.$lte)}`);
  if (seq.$gt !== undefined) out.push(`m.seq > ${p.add(seq.$gt)}`);
  if (seq.$gte !== undefined) out.push(`m.seq >= ${p.add(seq.$gte)}`);
  return out;
}

const LIVE_ROWS_IN =
  SQL(`/* pipeshub:conversation.live_rows_in */ SELECT @{M} FROM conversation.chat_messages m
  WHERE m.org_id = $1 AND m.session_id = $2::text AND m.removed_at IS NULL AND @{WHERE} ORDER BY @{ORDER} LIMIT @{LIM}`);

/** The live rows of one session of its types and `seq` bounds, `seq`-ordered, at most `limit` (all for 0). */
export function listLiveRowsIn(
  sessionId: string,
  orgId: string,
  where: RowRange,
  sort: 1 | -1,
  limit: number,
  tx?: Tx,
): Promise<Row[]> {
  const sid = oidOf(sessionId);
  if (!sid) return Promise.resolve([]);
  return inUnit(tx, { write: false }, async (k) => {
    assertOrg(k, orgId);
    const p = new Params();
    p.add(k.orgId);
    p.add(sid);
    const text = fill(LIVE_ROWS_IN, {
      WHERE: rangeSql(k, where, p),
      ORDER: sort === 1 ? 'm.seq' : 'm.seq DESC',
      LIM: p.add(limit > 0 ? limit : null),
    });
    const { rows } = await k.query<MessageSqlRow>(text, p.values);
    return rows.map((r) => storedRowOf(r, k.orgId));
  });
}

/**
 * A range's conditions on a session's rows (beside its org, session and liveness): the types it asks for, `seq` bounds,
 * the edition's conditions and a type left out.
 */
function rangeSql(k: PgKernelTx, where: RowRange, p: Params): string {
  if (where.orgId !== undefined) assertOrg(k, where.orgId);
  const conds: string[] = [];
  if (where.messageType !== undefined)
    conds.push(
      typeof where.messageType === 'string'
        ? `m.message_type = ${p.add(where.messageType)}`
        : `m.message_type = ANY(${p.add([...where.messageType])}::text[])`,
    );
  conds.push(...seqSql(where.seq, p));
  if (where.edition !== undefined) conds.push(editionRowSql(where.edition, p));
  if (where.notMessageType !== undefined)
    conds.push(`m.message_type <> ${p.add(where.notMessageType)}`);
  return conds.length ? conds.join(' AND ') : 'TRUE';
}

const LIVE_ROW_IN =
  SQL(`/* pipeshub:conversation.live_row_in */ SELECT @{M} FROM conversation.chat_messages m
  WHERE m.org_id = $1 AND m.session_id = $2::text AND m.id = $3::text AND m.removed_at IS NULL AND @{WHERE}`);

export function findLiveRowIn(
  sessionId: string,
  messageId: string,
  where: RowRange,
  tx?: Tx,
): Promise<Row | null> {
  const sid = oidOf(sessionId);
  const mid = oidOf(messageId);
  if (!sid || !mid) return Promise.resolve(null);
  return inUnit(tx, { write: false }, async (k) => {
    const p = new Params();
    p.add(k.orgId);
    p.add(sid);
    p.add(mid);
    const { rows } = await k.query<MessageSqlRow>(
      fill(LIVE_ROW_IN, { WHERE: rangeSql(k, where, p) }),
      p.values,
    );
    return rows[0] ? storedRowOf(rows[0], k.orgId) : null;
  });
}

const COUNT_LIVE_ROWS_IN = `/* pipeshub:conversation.count_live_rows_in */ SELECT count(*)::int AS n FROM conversation.chat_messages m
  WHERE m.org_id = $1 AND m.session_id = $2::text AND m.removed_at IS NULL AND @{WHERE}`;

export function countLiveRowsIn(
  sessionId: string,
  where: RowRange,
  tx?: Tx,
): Promise<number> {
  const sid = oidOf(sessionId);
  if (!sid) return Promise.resolve(0);
  return inUnit(tx, { write: false }, async (k) => {
    const p = new Params();
    p.add(k.orgId);
    p.add(sid);
    const { rows } = await k.query<{ n: number }>(
      fill(COUNT_LIVE_ROWS_IN, { WHERE: rangeSql(k, where, p) }),
      p.values,
    );
    return rows[0]?.n ?? 0;
  });
}

const MARKER_CONTENTS = `/* pipeshub:conversation.live_marker_contents */ SELECT m.content FROM conversation.chat_messages m
  WHERE m.org_id = $1 AND m.session_id = $2::text AND m.removed_at IS NULL AND @{WHERE}
    AND strpos(m.content, '::artifact[') > 0 AND m.sender_id IS NULL`;

/** The text of the live rows of a range that carry an artifact marker (`::artifact[`), of the owner's own turns. */
export function listLiveMarkerContents(
  sessionId: string,
  where: RowRange,
): Promise<string[]> {
  const sid = oidOf(sessionId);
  if (!sid) return Promise.resolve([]);
  return inUnit(undefined, { write: false }, async (k) => {
    const p = new Params();
    p.add(k.orgId);
    p.add(sid);
    const { rows } = await k.query<{ content: string | null }>(
      fill(MARKER_CONTENTS, { WHERE: rangeSql(k, where, p) }),
      p.values,
    );
    return rows.map((r) => (typeof r.content === 'string' ? r.content : ''));
  });
}

const ROWS_TO_COPY =
  SQL(`/* pipeshub:conversation.rows_to_copy */ SELECT @{M}, m.provenance, m.label_history FROM conversation.chat_messages m
  WHERE m.org_id = $1 AND m.session_id = $2::text AND m.removed_at IS NULL AND @{WHERE} ORDER BY m.seq LIMIT @{LIM}`);

/** One batch of live rows of a range to copy, `seq`-ordered, with their labels (a copy keeps its answer's label). */
export function listRowsToCopy(
  sessionId: string,
  where: RowRange,
  limit: number,
  tx?: Tx,
): Promise<Row[]> {
  const sid = oidOf(sessionId);
  if (!sid) return Promise.resolve([]);
  return inUnit(tx, { write: false }, async (k) => {
    const p = new Params();
    p.add(k.orgId);
    p.add(sid);
    const text = fill(ROWS_TO_COPY, {
      WHERE: rangeSql(k, where, p),
      LIM: p.add(limit > 0 ? limit : null),
    });
    const { rows } = await k.query<
      MessageSqlRow & { provenance: unknown; label_history: unknown[] }
    >(text, p.values);
    return rows.map((r) => ({
      ...storedRowOf(r, k.orgId),
      ...(r.provenance !== null && { provenance: r.provenance }),
      ...(r.label_history.length > 0 && { labelHistory: r.label_history }),
    }));
  });
}

const LIVE_ROWS_OF_SESSIONS =
  SQL(`/* pipeshub:conversation.live_rows_of_sessions */ SELECT @{M} FROM conversation.chat_messages m
  WHERE m.org_id = $1 AND m.session_id = ANY($2::text[]) AND m.removed_at IS NULL ORDER BY m.seq`);

/** The live rows of several sessions of the org in one read, `seq`-ordered. */
export function listLiveRowsOfSessions(
  sessionIds: readonly string[],
  orgId: string,
): Promise<Row[]> {
  const ids = oidsOf(sessionIds);
  if (!ids.length) return Promise.resolve([]);
  return inUnit(undefined, { write: false }, async (k) => {
    assertOrg(k, orgId);
    const { rows } = await k.query<MessageSqlRow>(LIVE_ROWS_OF_SESSIONS, [
      k.orgId,
      ids,
    ]);
    return rows.map((r) => storedRowOf(r, k.orgId));
  });
}

const LIVE_ROWS_BEFORE = (withLabels: boolean): string =>
  SQL(
    `/* pipeshub:conversation.live_rows_before */ SELECT @{M}@{LABEL} FROM conversation.chat_messages m
  WHERE m.org_id = $1 AND m.session_id = $2::text AND m.seq < $3 AND m.removed_at IS NULL ORDER BY m.seq`,
    { LABEL: withLabels ? ', m.label' : '' },
  );

/** The live rows of a session before a place in it, oldest first: the history a turn is answered from. */
export function listLiveRowsBefore(
  sessionId: string,
  seq: number,
  tx?: Tx,
  opts: { withLabels?: boolean } = {},
): Promise<Row[]> {
  const sid = oidOf(sessionId);
  if (!sid) return Promise.resolve([]);
  return inUnit(tx, { write: false }, async (k) => {
    const sql = LIVE_ROWS_BEFORE(opts.withLabels === true);
    const { rows } = await k.query<MessageSqlRow>(sql, [k.orgId, sid, seq]);
    return rows.map((r) => storedRowOf(r, k.orgId));
  });
}
