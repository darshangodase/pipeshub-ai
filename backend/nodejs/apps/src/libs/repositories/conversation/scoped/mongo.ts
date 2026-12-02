/**
 * How MongoDB reads the store-neutral scopes, states and patches of `../scope`: the filters and updates the chat
 * handlers built themselves before they went through the repository, key for key. An edition's parts are compiled by
 * the compilers it registered (`registerEditionCompilers('mongo', …)`).
 */
import mongoose, { QueryFilter } from 'mongoose';
import { ChatSession } from '../../../../modules/enterprise_search/schema/chat.session.schema';
import {
  ChatSessionMessage,
  NOT_REMOVED,
} from '../../../../modules/enterprise_search/schema/chat.session.message.schema';
import type {
  IChatSessionDocument,
  IChatSessionMessageDocument,
} from '../../../../modules/enterprise_search/types/conversation.interfaces';
import { asQueryFilter } from '../../../utils/mongo-filter';
import { sessionOf } from '../../mongo';
import { toPlain } from '../../plain';
import type { Tx } from '../../uow';
import type {
  ChatSessionDto,
  ContentMatchAnswer,
  ContentMatchCandidates,
  SelectedPageQuery,
  TurnSessionPatch,
  VisibleSummaryRow,
} from '../types';
import {
  editionCompilers,
  mergePatches,
  type EditionCompilers,
  type ArchivedState,
  type OwnAgentChats,
  type ScopeTarget,
  type SessionCondition,
  type SessionFields,
  type SessionKindScope,
  type SessionListParams,
  type SessionListState,
  type SessionPatch,
  type SessionReadScope,
  type SessionRef,
  type SessionSearch,
  type SessionSelection,
} from '../scope';

export type SessionFilter = QueryFilter<IChatSessionDocument>;
type Clause = Record<string, unknown>;

const oid = (id: string): mongoose.Types.ObjectId =>
  new mongoose.Types.ObjectId(id);

const compilers = (): EditionCompilers<SessionFilter> =>
  editionCompilers<SessionFilter>('mongo');

/** Matches nothing; the shape the guards used for an empty scope. */
export const NO_MATCH: SessionFilter = { $and: [{ _id: { $in: [] } }] };

function kindClause(target: ScopeTarget): Clause {
  if (target.kind === 'any') return {};
  if (target.kind === 'chat') return { sessionType: 'chat' };
  if (target.agentKey === undefined || target.agentKey === '') {
    throw new Error('An agent filter needs an agentKey');
  }
  return { sessionType: 'agent', agentKey: target.agentKey };
}

/** A read scope, always `{ $and: [clause] }` so appended conditions cannot overwrite the access `$or`. */
export function readScopeFilter(scope: SessionReadScope): SessionFilter {
  if (scope.edition !== undefined) return compilers().readScope(scope);
  const branches: Clause[] = [];
  if (scope.owned) {
    branches.push({ userId: oid(scope.userId) });
  }
  if (scope.shared) {
    if (scope.shareRows) {
      branches.push({
        isShared: true,
        sharedWith: { $elemMatch: { userId: oid(scope.userId) } },
      });
    }
    if (scope.projectIds.length > 0) {
      branches.push({
        projectVisibility: 'project',
        projectId: { $in: scope.projectIds.map(oid) },
      });
    }
  }
  if (branches.length === 0) {
    return NO_MATCH;
  }
  return {
    $and: [
      {
        orgId: oid(scope.orgId),
        isDeleted: false,
        ...kindClause(scope.target),
        $or: branches,
      },
    ],
  };
}

/** The kind a by-id read of one conversation addresses. */
export function kindFilter(kind: SessionKindScope): Clause {
  if (kind.kind === 'chat') return { sessionType: 'chat' };
  if (kind.kind === 'agent') return { sessionType: 'agent' };
  return compilers().kind(kind.edition);
}

/** An archive list's state. */
export function archivedFilter(state: ArchivedState): Clause {
  return state.kind === 'flag'
    ? { isArchived: true, archivedBy: { $exists: true } }
    : compilers().archivedState(state.edition);
}

export const conditionFilter = (c: SessionCondition): Clause =>
  compilers().condition(c.edition);

/** A list's own conditions, in the order the handlers wrote them. */
export function stateFilter(state: SessionListState | undefined): Clause {
  if (state === undefined) return {};
  const archived =
    state.archived === undefined
      ? {}
      : state.archived === 'no'
        ? { isArchived: false }
        : state.archived === 'notTrue'
          ? { isArchived: { $ne: true } }
          : archivedFilter(state.archived);
  return {
    ...archived,
    ...(state.plainChatsOnly && { sessionType: 'chat' }),
    ...(state.id !== undefined
      ? { _id: oid(state.id) }
      : state.listedOnly
        ? { compareOf: { $exists: false } }
        : {}),
    ...(state.status !== undefined && { status: state.status }),
  };
}

/** The `?projectId=`, date range and `?shared=` conditions, apart from access, state and search. */
export function paramsFilter(params: SessionListParams | undefined): Clause {
  if (params === undefined) return {};
  const constraints: Clause = {};
  if (params.projectFilter?.kind === 'unassigned') {
    constraints.projectId = { $exists: false };
  } else if (params.projectFilter) {
    constraints.projectId = oid(params.projectFilter.id);
  }
  if (params.startDate || params.endDate) {
    const createdAt: { $gte?: Date; $lte?: Date } = {};
    if (params.startDate) createdAt.$gte = params.startDate;
    if (params.endDate) createdAt.$lte = params.endDate;
    constraints.createdAt = createdAt;
  }
  if (params.isSharedFilter !== undefined) {
    constraints.isShared = params.isSharedFilter;
  }
  return constraints;
}

export const listSearchClause = ({
  escaped,
  contentMatchIds,
}: SessionSearch): SessionFilter => ({
  $or: [
    { title: { $regex: escaped, $options: 'i' } },
    ...(contentMatchIds && contentMatchIds.length > 0
      ? [{ _id: { $in: contentMatchIds.map(oid) } }]
      : []),
  ],
});

/**
 * Access, state and search stay separate `$and` members so none can overwrite another's `$or`.
 * An access `$or` (`{ $and: [{ ...scope, $or }, ...rest] }`) becomes the top-level `$or`, with every other
 * member repeated in each branch: Mongo then reads each branch in index order and merges them, where an
 * `$or` under an `$and` is read in full and sorted in memory.
 */
export const composeListFilter = (
  listFilter: SessionFilter,
  ...parts: Array<SessionFilter | undefined>
): SessionFilter => {
  const members = [
    listFilter,
    ...parts.filter(
      (part): part is SessionFilter =>
        part !== undefined && Object.keys(part).length > 0,
    ),
  ];
  const [access, ...rest] =
    Object.keys(listFilter).length === 1 ? (listFilter.$and ?? []) : [];
  if (!Array.isArray(access?.$or)) {
    return { $and: members };
  }
  const { $or: branches, ...scope } = access;
  const others = [...rest, ...members.slice(1)];
  return {
    $or: branches.map((branch) => ({
      $and: [scope, branch, ...others],
    })),
  };
};

/**
 * `filter` and `clause`, with `clause` added to each branch when `filter` is one top-level `$or` (as
 * `composeListFilter` builds a list's): an `$or` under an `$and` is read in full and sorted in memory, where a
 * top-level one is read branch by branch in index order.
 */
export const andInEachBranch = (
  filter: SessionFilter,
  clause: SessionFilter,
): SessionFilter => {
  const branches = (filter as { $or?: unknown }).$or;
  if (Object.keys(filter).length !== 1 || !Array.isArray(branches)) {
    return { $and: [filter, clause] };
  }
  return {
    $or: branches.map((branch: SessionFilter) =>
      Object.keys(branch).length === 1 && Array.isArray(branch.$and)
        ? { $and: [...branch.$and, clause] }
        : { $and: [branch, clause] },
    ),
  };
};

/** The caller's own agent chats, of every agent but the excluded ones, with the edition's archive clause. */
function ownAgentChatsFilter(
  scope: OwnAgentChats,
  state: SessionListState | undefined,
  params: SessionListParams | undefined,
  ...more: Array<SessionFilter | undefined>
): SessionFilter {
  return composeListFilter(
    {
      orgId: oid(scope.orgId),
      isDeleted: false,
      sessionType: 'agent',
      userId: oid(scope.userId),
      ...(scope.excludeAgentKeys !== null && {
        agentKey: { $nin: [...scope.excludeAgentKeys] },
      }),
    },
    stateFilter(state),
    paramsFilter(params),
    scope.ownArchived && archivedFilter(scope.ownArchived),
    ...more,
  );
}

/** One list's filter: its scope, state and parameters, and a search when it has one. */
export function selectionFilter(
  sel: SessionSelection,
  search?: SessionSearch,
): SessionFilter {
  const searched = search && listSearchClause(search);
  if ('kind' in sel.scope) {
    return ownAgentChatsFilter(sel.scope, sel.state, sel.params, searched);
  }
  return composeListFilter(
    readScopeFilter(sel.scope),
    stateFilter(sel.state),
    paramsFilter(sel.params),
    searched,
  );
}

/** Several lists read together: any of them. */
export const selectionsFilter = (
  sels: readonly SessionSelection[],
): SessionFilter =>
  sels.length === 1
    ? selectionFilter(sels[0] as SessionSelection)
    : { $or: sels.map((sel) => selectionFilter(sel)) };

/** A read's `select`: the named fields only, or every field but these. */
export const selectOf = (fields: SessionFields): string =>
  'include' in fields
    ? fields.include.join(' ')
    : 'exclude' in fields
      ? fields.exclude.map((field) => `-${field}`).join(' ')
      : fields.alsoHidden.map((field) => `+${field}`).join(' ');

/** Array-of-ids fields store driver ids: what the edition's hooks hand over as strings, typed as the field is. */
const idForArray = (field: string, value: string): unknown => {
  const path = ChatSession.schema.path(field) as
    { caster?: { instance?: string } } | undefined;
  return path?.caster?.instance === 'ObjectId' ? oid(value) : value;
};

/** A patch as update operators. Every part is optional; an empty patch is `{}`. */
export function updateOf(patch: SessionPatch): Record<string, unknown> {
  const p = mergePatches(patch);
  return {
    ...(p.set && { $set: { ...p.set } }),
    ...(p.unset && {
      $unset: Object.fromEntries(p.unset.map((field) => [field, ''] as const)),
    }),
    ...(p.inc && { $inc: { ...p.inc } }),
    ...(p.addToSet && {
      $addToSet: Object.fromEntries(
        Object.entries(p.addToSet).map(([k, v]) => [k, idForArray(k, v)]),
      ),
    }),
    ...(p.pull && {
      $pull: Object.fromEntries(
        Object.entries(p.pull).map(([k, v]) => [k, idForArray(k, v)]),
      ),
    }),
  };
}

// ---- list reads

/** Lists count matches up to this many; one row past the page tells whether another page follows. */
export const LIST_COUNT_CAP = 1000;

const plainRows = (rows: unknown[]): Array<Record<string, unknown>> =>
  rows.map((row) => toPlain<Record<string, unknown>>(row));

/** The caller's own pins: their `isPinned` as creator, and the ones an edition keeps for them. */
const pinnedByCaller = (
  userId: string,
  ownPinIds: readonly string[],
): SessionFilter => ({
  $or: [
    { isPinned: true, userId: oid(userId) },
    { _id: { $in: ownPinIds.map(oid) } },
  ],
});

/**
 * Rows `skip` to `skip + count` of `filter` with the `pinned` ones first, each part in `sort` order:
 * what one sort with the pin as its first key returns, for a pin `find` can't sort by.
 */
const pinnedFirstRows = async (
  filter: SessionFilter,
  pinned: SessionFilter,
  sort: Record<string, 1 | -1>,
  skip: number,
  count: number,
  select: string,
): Promise<object[]> => {
  const pinnedRows = await ChatSession.find({ $and: [filter, pinned] })
    .sort(sort)
    .limit(LIST_COUNT_CAP)
    .select(select)
    .lean()
    .exec();
  const head = pinnedRows.slice(skip, skip + count);
  if (head.length === count) return head;
  const pinnedIds = pinnedRows.map((row) => row._id);
  const rest = await ChatSession.find(
    pinnedIds.length === 0
      ? filter
      : andInEachBranch(filter, { _id: { $nin: pinnedIds } }),
  )
    .sort(sort)
    .skip(Math.max(0, skip - pinnedRows.length))
    .limit(count - head.length)
    .select(select)
    .lean()
    .exec();
  return [...head, ...rest];
};

export async function listSelected(
  q: SelectedPageQuery,
): Promise<Array<Record<string, unknown>>> {
  const filter = selectionFilter(q.selection, q.search);
  const select = selectOf(q.fields);
  const rows =
    q.pinnedFirst === undefined
      ? await ChatSession.find(filter)
          .sort(q.sort as never)
          .skip(q.skip)
          .limit(q.limit)
          .select(select)
          .lean()
          .exec()
      : await pinnedFirstRows(
          filter,
          pinnedByCaller(q.pinnedFirst.userId, q.pinnedFirst.ownPinIds),
          q.sort,
          q.skip,
          q.limit,
          select,
        );
  return plainRows(rows);
}

export async function countSelected(
  selection: SessionSelection,
  search: SessionSearch | undefined,
  cap: number | undefined,
): Promise<number> {
  const filter = selectionFilter(selection, search);
  return cap === undefined
    ? ChatSession.countDocuments(filter)
    : ChatSession.countDocuments(filter, { limit: cap });
}

// ---- content search

/** The rows an answer is stored as, which a reader may be shown or not. */
const ANSWER_ROW_TYPES: Array<'bot_response' | 'error'> = [
  'bot_response',
  'error',
];

export async function contentMatchCandidates(q: {
  orgId: string;
  ownerId: string;
  escapedSearch: string;
  within?: readonly SessionSelection[];
  limit: number;
  answersChecked: number;
}): Promise<ContentMatchCandidates | null> {
  if (!mongoose.isValidObjectId(q.ownerId)) {
    return null;
  }
  const owner = oid(q.ownerId);
  const ownChats: SessionFilter = {
    orgId: oid(q.orgId),
    userId: owner,
  };
  const sessionFilter = q.within ? selectionsFilter(q.within) : undefined;
  const own = (
    await ChatSession.find(
      sessionFilter ? { $and: [sessionFilter, ownChats] } : ownChats,
    )
      .sort({ lastActivityAt: -1, _id: -1 })
      .limit(q.limit)
      .select('_id')
      .lean()
      .exec()
  ).map((row) => row._id);
  if (own.length === 0) {
    return null;
  }
  const matching = {
    orgId: oid(q.orgId),
    sessionId: { $in: own },
    // A row with no author is the owner's: only the owner added turns before authorship was stored.
    authorUserId: { $in: [owner, null] },
    requestedBy: { $in: [owner, null] },
    messageType: { $ne: 'tool_call' },
    content: { $regex: q.escapedSearch, $options: 'i' },
    ...NOT_REMOVED,
  };
  // The caller's own words match as they are; their own answers only while they may still see them (the caller's check).
  const rows = await ChatSessionMessage.aggregate<{
    _id: mongoose.Types.ObjectId;
  }>([
    {
      $match: {
        ...matching,
        messageType: { $nin: ['tool_call', ...ANSWER_ROW_TYPES] },
      },
    },
    { $group: { _id: '$sessionId' } },
    // One more than the cap, to tell whether the search was cut short.
    { $limit: q.limit + 1 },
  ]);
  const answers = await ChatSessionMessage.find(
    asQueryFilter<IChatSessionMessageDocument>({
      ...matching,
      messageType: { $in: ANSWER_ROW_TYPES },
    }),
  )
    .sort({ _id: -1 })
    .limit(q.answersChecked)
    .select('_id sessionId messageType requestedBy labelVer content parts')
    .lean()
    .exec();
  return {
    sessionIds: rows.map((r) => String(r._id)),
    answers: answers.map((a) => toPlain<ContentMatchAnswer>(a)),
  };
}

// ---- one conversation

/**
 * A `SessionRef` as a filter: the edition's condition, the id, the org, the owner, the state, the agent, then the
 * kind, which an edition's kind may narrow further (the handlers spread it last).
 */
export const refFilter = (ref: SessionRef): SessionFilter => ({
  ...(ref.condition && conditionFilter(ref.condition)),
  _id: ref.id,
  ...(ref.orgId !== undefined && { orgId: ref.orgId }),
  ...(ref.userId !== undefined && { userId: ref.userId }),
  ...(ref.live !== false && { isDeleted: false }),
  ...(ref.archived === false && { isArchived: false }),
  ...(ref.archived === 'notTrue' && { isArchived: { $ne: true } }),
  ...(ref.agentKey !== undefined && { agentKey: ref.agentKey }),
  ...(ref.kind && kindFilter(ref.kind)),
});

/** The fields a conversation's detail reads before its rows; the newest saved failure only. */
const DETAIL_FIELDS = {
  orgId: 1,
  title: 1,
  initiator: 1,
  createdAt: 1,
  isShared: 1,
  sharedWith: 1,
  status: 1,
  failReason: 1,
  // The newest saved failure tells whose run `failReason` is from; the response never carries it.
  conversationErrors: { $slice: -1 },
  // Who asked the run that failed, so `Failed` is said to them alone; never sent.
  failedRunBy: 1,
  modelInfo: 1,
  projectId: 1,
  projectVisibility: 1,
  // Where a fork came from (and a chat's agent), for `resolveForkOrigin` / `resolveForks`.
  metadata: 1,
  // Read before the rows: a change that lands while they are read moves `rev` past this value, so a reader that
  // resumes from it still gets that change.
  rev: 1,
} as const;

export async function findSessionDetail(
  ref: SessionRef,
  opts: { withAgentKey: boolean },
): Promise<ChatSessionDto | null> {
  const row = await ChatSession.findOne(refFilter(ref))
    .select({ ...DETAIL_FIELDS, ...(opts.withAgentKey && { agentKey: 1 }) })
    .lean()
    .exec();
  return row ? toPlain<ChatSessionDto>(row) : null;
}

export async function findSession(
  ref: SessionRef,
  opts: { fields?: SessionFields; tx?: Tx } = {},
): Promise<ChatSessionDto | null> {
  const session = sessionOf(opts.tx);
  const doc =
    opts.fields === undefined && session === undefined
      ? await ChatSession.findOne(refFilter(ref))
      : await ChatSession.findOne(
          refFilter(ref),
          opts.fields === undefined ? null : selectOf(opts.fields),
          { session },
        );
  return doc ? toPlain<ChatSessionDto>(doc) : null;
}

export async function updateSession(
  ref: SessionRef,
  patch: SessionPatch,
  opts: {
    tx?: Tx;
    runValidators?: boolean;
    timestamps?: boolean;
    json?: boolean;
  } = {},
): Promise<ChatSessionDto | null> {
  const session = sessionOf(opts.tx);
  const doc = await ChatSession.findOneAndUpdate(
    refFilter(ref),
    updateOf(patch),
    {
      returnDocument: 'after',
      ...(session && { session }),
      ...(opts.runValidators && { runValidators: true }),
      ...(opts.timestamps === false && { timestamps: false }),
    },
  );
  return doc
    ? toPlain<ChatSessionDto>(doc, opts.json ? { json: true } : undefined)
    : null;
}

/** How many `conversationErrors` a session keeps, newest last. */
const MAX_CONVERSATION_ERRORS = 50;

/**
 * The terminal write of a turn: only the fields the turn changed, conditional on the session still being live and,
 * with a lease, on this run still holding it. A stale copy in memory never overwrites a newer one. False when nothing
 * matched.
 */
export async function patchTurnSession(
  sessionId: string,
  patch: TurnSessionPatch,
  condition?: SessionCondition,
  tx?: Tx,
): Promise<boolean> {
  const $set: Record<string, unknown> = {
    ...(patch.title !== undefined && { title: patch.title }),
    lastActivityAt: patch.lastActivityAt,
  };
  if (patch.status !== undefined) $set.status = patch.status;
  if (patch.failReason !== undefined) $set.failReason = patch.failReason;
  if (patch.failedRunBy !== undefined)
    $set.failedRunBy = oid(patch.failedRunBy);
  for (const [field, value] of Object.entries(patch.modelInfo ?? {})) {
    $set[`modelInfo.${field}`] = value;
  }
  const session = sessionOf(tx);
  const result = await ChatSession.updateOne(
    {
      ...(condition && conditionFilter(condition)),
      _id: sessionId,
      isDeleted: false,
    },
    {
      $set,
      ...(patch.clearFailReason && { $unset: { failReason: 1 } }),
      ...(patch.error !== undefined && {
        $push: {
          conversationErrors: {
            $each: [patch.error],
            $slice: -MAX_CONVERSATION_ERRORS,
          },
        },
      }),
    },
    session ? { session } : undefined,
  );
  return result.matchedCount > 0;
}

/**
 * Soft-deletes one agent chat of the org: found live first, then `beforeDelete` (a throw keeps the chat), then the
 * flags set and saved. Null when there is none; a malformed id matches nothing.
 */
export async function softDeleteAgentChat(
  q: { id: string; agentKey: string; orgId: string },
  userId: string,
  beforeDelete?: () => Promise<void>,
): Promise<ChatSessionDto | null> {
  try {
    const conversation = await ChatSession.findOne({
      sessionType: 'agent',
      _id: q.id,
      agentKey: q.agentKey,
      orgId: q.orgId,
      isDeleted: false,
    });
    if (!conversation) {
      return null;
    }
    await beforeDelete?.();
    conversation.isDeleted = true;
    conversation.deletedBy = userId as never;
    conversation.lastActivityAt = Date.now();
    // As the document serialises in a response (`toJSON`: maps as plain objects).
    return toPlain<ChatSessionDto>(await conversation.save(), { json: true });
  } catch (error: unknown) {
    if (error instanceof mongoose.Error.CastError) {
      return null;
    }
    throw error;
  }
}

/**
 * Titles of the sessions of `ids` that `scope` reaches, for display only: an archived one only where the archive opens
 * it (its owner, and people an assistant chat is shared with); a Compare models branch never.
 */
export async function listTitlesIn(
  scope: SessionReadScope,
  ids: readonly string[],
  userId: string,
): Promise<VisibleSummaryRow[]> {
  const objectIds = [...new Set(ids.filter(Boolean))]
    .filter((id) => mongoose.Types.ObjectId.isValid(id))
    .map(oid);
  if (!objectIds.length) {
    return [];
  }
  const userObjectId = oid(userId);
  const sessions = await ChatSession.find(
    {
      $and: [
        readScopeFilter(scope),
        { _id: { $in: objectIds } },
        {
          $or: [
            { isArchived: { $ne: true } },
            { userId: userObjectId },
            {
              sessionType: { $ne: 'agent' },
              'sharedWith.userId': userObjectId,
            },
          ],
        },
        // A Compare models branch is opened by its id, never listed.
        { compareOf: { $exists: false } },
      ],
    },
    {
      _id: 1,
      title: 1,
      sessionType: 1,
      agentKey: 1,
      projectId: 1,
      isArchived: 1,
    },
  ).lean();
  return sessions.map((row) => toPlain<VisibleSummaryRow>(row));
}

/** Renames one conversation a guard granted and moves its `rev` (readers learn of a rename by it); the row as saved. */
export async function renameSession(
  ref: SessionRef,
  title: string,
  tx?: Tx,
): Promise<ChatSessionDto | null> {
  const session = sessionOf(tx);
  const conv = await ChatSession.findOne(
    refFilter(ref),
    null,
    session ? { session } : {},
  );
  if (!conv) {
    return null;
  }
  conv.title = title;
  conv.$inc('rev', 1);
  // A rename is no activity: the chat keeps its `updatedAt`.
  await conv.save({ ...(session ? { session } : {}), timestamps: false });
  return toPlain<ChatSessionDto>(conv);
}

// ---- archive aggregates

/**
 * An aggregate's `$project` for `fields`: those named, or everything but those, where an aggregate also leaves out
 * itself the paths a find never returns (`select: false`).
 */
export function projectionOf(fields: SessionFields): Record<string, 0 | 1> {
  if ('include' in fields) {
    return Object.fromEntries(
      fields.include.map((field) => [field, 1 as const]),
    );
  }
  if (!('exclude' in fields)) {
    throw new Error('An aggregate reads no hidden field');
  }
  const hidden: Record<string, 0> = {};
  ChatSession.schema.eachPath((path, type) => {
    if (
      (type as { options?: { select?: unknown } }).options?.select === false
    ) {
      hidden[path] = 0;
    }
  });
  return {
    ...(fields.exclude.includes('__v') && { __v: 0 as const }),
    ...hidden,
    ...Object.fromEntries(
      fields.exclude
        .filter((field) => field !== '__v')
        .map((field) => [field, 0 as const]),
    ),
  };
}

/**
 * Archived chats and agent chats matching a search, merged in one read (`source` tells which), with a count of each;
 * newest activity first.
 */
export async function searchArchivedSelected(q: {
  assistant: SessionSelection;
  agent: SessionSelection;
  search: SessionSearch;
  skip: number;
  limit: number;
  fields: SessionFields;
}): Promise<{
  rows: Array<Record<string, unknown>>;
  assistantCount: number;
  agentCount: number;
}> {
  const assistantFilter = selectionFilter(q.assistant, q.search);
  const agentFilter = selectionFilter(q.agent, q.search);
  const [rows, assistantCount, agentCount] = await Promise.all([
    ChatSession.aggregate([
      { $match: { $or: [assistantFilter, agentFilter] } },
      {
        $addFields: {
          source: {
            $cond: [{ $eq: ['$sessionType', 'agent'] }, 'agent', 'assistant'],
          },
        },
      },
      { $sort: { lastActivityAt: -1 } },
      { $skip: q.skip },
      { $limit: q.limit },
      { $project: projectionOf(q.fields) },
    ]),
    ChatSession.countDocuments(assistantFilter),
    ChatSession.countDocuments(agentFilter),
  ]);
  return {
    rows: rows.map((row) => toPlain<Record<string, unknown>>(row)),
    assistantCount,
    agentCount,
  };
}

/**
 * The caller's own archived agent chats grouped by agent, most recent activity first: one page of agents, each with
 * its newest `chatsPerAgent` chats and how many it has, and how many agents there are.
 */
export async function listArchivedAgentGroupsOf(q: {
  orgId: string;
  userId: string;
  archived: ArchivedState;
  ownArchived?: ArchivedState;
  excludeAgentKeys: readonly string[] | null;
  agentSkip: number;
  agentLimit: number;
  chatsPerAgent: number;
  fields: SessionFields;
}): Promise<{
  groups: Array<{
    agentKey: string;
    conversations: Array<Record<string, unknown>>;
    totalCount: number;
  }>;
  totalAgentCount: number;
}> {
  const ownedArchives = {
    orgId: oid(q.orgId),
    userId: oid(q.userId),
    ...archivedFilter(q.archived),
    isDeleted: false,
    sessionType: 'agent',
    ...(q.excludeAgentKeys !== null && {
      agentKey: { $nin: [...q.excludeAgentKeys] },
    }),
  };
  const filter = q.ownArchived
    ? { $and: [ownedArchives, archivedFilter(q.ownArchived)] }
    : ownedArchives;
  // Amazon DocumentDB does not support the $facet stage (see AWS aggregation compatibility).
  // Use a cheap count pipeline + the full data pipeline instead of $facet.
  const [countRows, rawGroups] = await Promise.all([
    ChatSession.aggregate<{ totalAgentCount: number }>([
      { $match: filter },
      { $group: { _id: '$agentKey' } },
      { $count: 'totalAgentCount' },
    ]),
    ChatSession.aggregate([
      { $match: filter },
      // Sort by lastActivityAt desc — must match the per-agent archive endpoint's default sort
      // so that the initial chats here align with page 1 of the per-agent pagination
      { $sort: { lastActivityAt: -1 as const } },
      // Only a row's fields go into the groups (no embedded messages of an older chat, nothing `select: false`).
      { $project: projectionOf(q.fields) },
      {
        $group: {
          _id: '$agentKey',
          conversations: { $push: '$$ROOT' },
          totalCount: { $sum: 1 },
          latestActivity: { $first: '$lastActivityAt' },
        },
      },
      // Sort agent groups by most recent activity
      { $sort: { latestActivity: -1 as const } },
      { $skip: q.agentSkip },
      { $limit: q.agentLimit },
      {
        $project: {
          agentKey: '$_id',
          conversations: {
            $slice: ['$conversations', q.chatsPerAgent],
          },
          totalCount: 1,
        },
      },
    ]),
  ]);
  return {
    groups: rawGroups.map((g) =>
      toPlain<{
        agentKey: string;
        conversations: Array<Record<string, unknown>>;
        totalCount: number;
      }>(g),
    ),
    totalAgentCount: countRows[0]?.totalAgentCount ?? 0,
  };
}

// ---- a project's conversations

/** The live conversations of one project that `scope` reaches, newest activity first: the project's chat list. */
export async function listProjectSessions(q: {
  scope: SessionReadScope;
  projectId: string;
  skip: number;
  limit: number;
  fields: SessionFields;
}): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  const filter = asQueryFilter<IChatSessionDocument>({
    $and: [
      readScopeFilter(q.scope),
      { projectId: oid(q.projectId) },
      // A Compare models branch is opened by its id, never listed.
      { compareOf: { $exists: false } },
    ],
  });
  const [rows, total] = await Promise.all([
    ChatSession.find(filter)
      .sort({ lastActivityAt: -1, _id: -1 })
      .skip(q.skip)
      .limit(q.limit)
      .select(selectOf(q.fields))
      .lean()
      .exec(),
    ChatSession.countDocuments(filter),
  ]);
  return { rows: plainRows(rows), total };
}

/** How many conversations of each project `scope` reaches: what a project's row counts. */
export async function countProjectSessionsIn(
  scope: SessionReadScope,
  projectIds: readonly string[],
): Promise<Map<string, number>> {
  if (projectIds.length === 0) return new Map();
  const counts = await ChatSession.aggregate<{ _id: unknown; count: number }>([
    {
      // `$match` skips the casting `find` does, so string ids would match nothing.
      $match: ChatSession.where({
        $and: [
          readScopeFilter(scope),
          { projectId: { $in: [...projectIds] } },
          // A Compare models branch is opened by its id, never listed.
          { compareOf: { $exists: false } },
        ],
      }).cast() as SessionFilter,
    },
    { $group: { _id: '$projectId', count: { $sum: 1 } } },
  ]);
  return new Map(counts.map((c) => [String(c._id), c.count]));
}

/** The ids of every conversation filed under a project, deleted or not. */
export async function listSessionIdsOfProject(
  projectId: string,
): Promise<string[]> {
  const rows = await ChatSession.find({ projectId }, { _id: 1 }).lean().exec();
  return rows.map((row) => String(row._id));
}

/** Applies one patch to several conversations by id (an edition's access version, say). */
export async function patchSessions(
  ids: readonly string[],
  patch: SessionPatch,
): Promise<void> {
  await ChatSession.updateMany(
    { _id: { $in: ids.map(oid) } },
    updateOf(patch),
  ).exec();
}
