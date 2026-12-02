/**
 * How PostgreSQL reads the store-neutral scopes, states and patches of `../scope`, and the reads and writes the chat
 * handlers make through them: the same rows, in the same order, as `scoped/mongo.ts` reads. Every statement names the
 * org as `$1`; values are parameters (`Params`), and statements are static text with `@{NAME}` markers. An edition's
 * parts are compiled by the compilers it registered (`registerEditionCompilers('postgres', …)`), each a fragment that
 * adds its own parameters.
 */
import { randomUUID } from 'crypto';
import type { Tx as PgKernelTx } from '../../../db';
import { CONVERSATION_STATUS } from '../../../../modules/enterprise_search/constants/constants';
import { ConflictError } from '../../errors';
import { writeShareRows } from '../share-rows';
import {
  Params,
  assertOrg,
  fill,
  inUnit,
  likeEscape,
  newObjectId,
  oidOf,
  oidsOf,
  unescapeRegex,
} from '../../pg-util';
import { stripNul } from '../../strip-nul';
import type { Tx } from '../../uow';
import { SQL, orderBy } from '../pg-sql';
import { sessionDto, type SessionRow } from '../pg-rows';
import { isExtensionField } from '../../extension-fields';
import { extAfter, NO_EXT_WRITE } from '../../pg-ext';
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
import type {
  ChatSessionDto,
  ContentMatchAnswer,
  ContentMatchCandidates,
  RunReservation,
  SelectedPageQuery,
  TurnSessionPatch,
  VisibleSummaryRow,
} from '../types';

/** A condition that adds its own parameters. */
export type PgFragment = (p: Params) => string;

const compilers = (): EditionCompilers<PgFragment> =>
  editionCompilers<PgFragment>('postgres');

const LEAN = { doc: false, version: false } as const;
const DOC = { doc: true, version: true } as const;
const LIVE = CONVERSATION_STATUS.INPROGRESS;
const ACTIVE_RUN_WINDOW_MS = 10 * 60 * 1000;
const ACTIVE_RUN_POLL_MS = 250;
/** Lists count matches up to this many, and read at most this many pinned rows (as on the document store). */
const LIST_COUNT_CAP = 1000;

/** A new parameter holding an id as stored (lower-case hex); a malformed one matches nothing. */
const idParam = (p: Params, id: string): string => p.add(oidOf(id) ?? '');

/** A `LIMIT` value: the document store reads every row for a limit of 0, and so does `LIMIT NULL`. */
const limitOf = (n: number): number | null => (n > 0 ? n : null);

/** The user (a new parameter) has a member row of `s`, whatever its level. */
const memberOf = (p: Params, userId: string): string =>
  'EXISTS (SELECT 1 FROM conversation.session_members w WHERE w.org_id = $1 AND w.session_id = s.id AND w.user_id = ' +
  idParam(p, userId) +
  '::text)';

/** `ids` (a new parameter) as a text array, for `= ANY(…)`. */
const idsParam = (p: Params, ids: readonly string[]): string =>
  `${p.add(oidsOf(ids))}::text[]`;

function kindSql(target: ScopeTarget, p: Params): string {
  if (target.kind === 'any') return 'TRUE';
  if (target.kind === 'chat') return "s.session_type = 'chat'";
  if (target.agentKey === undefined || target.agentKey === '') {
    throw new Error('An agent filter needs an agentKey');
  }
  return `(s.session_type = 'agent' AND s.agent_key = ${p.add(target.agentKey)})`;
}

/** A read scope: live sessions of the kind that the caller owns, is a member of while shared, or reads through a project. */
export function readScopeSql(scope: SessionReadScope, p: Params): string {
  if (scope.edition !== undefined) return compilers().readScope(scope)(p);
  const branches: string[] = [];
  if (scope.owned)
    branches.push(`s.user_id = ${idParam(p, scope.userId)}::text`);
  if (scope.shared) {
    if (scope.shareRows)
      branches.push(`(s.is_shared AND ${memberOf(p, scope.userId)})`);
    if (scope.projectIds.length > 0)
      branches.push(
        `(s.project_visibility = 'project' AND s.project_id = ANY(${idsParam(p, scope.projectIds)}))`,
      );
  }
  if (branches.length === 0) return 'FALSE';
  return `(NOT s.is_deleted AND ${kindSql(scope.target, p)} AND (${branches.join(' OR ')}))`;
}

export function kindRefSql(kind: SessionKindScope, p: Params): string {
  if (kind.kind === 'chat') return "s.session_type = 'chat'";
  if (kind.kind === 'agent') return "s.session_type = 'agent'";
  return compilers().kind(kind.edition)(p);
}

/** The archive's rows: archived with an archivist (an explicit null one included), or the edition's own state. */
export function archivedSql(state: ArchivedState, p: Params): string {
  return state.kind === 'flag'
    ? "(s.is_archived AND (s.archived_by IS NOT NULL OR 'archived_by' = ANY(s.nulls)))"
    : compilers().archivedState(state.edition)(p);
}

/** An edition's condition, grouped: it joins other conditions with AND, and may hold an OR of its own. */
const conditionSql = (c: SessionCondition, p: Params): string =>
  `(${compilers().condition(c.edition)(p)})`;

export function stateSql(
  state: SessionListState | undefined,
  p: Params,
): string[] {
  if (state === undefined) return [];
  const out: string[] = [];
  if (state.archived === 'no' || state.archived === 'notTrue')
    out.push('NOT s.is_archived');
  else if (state.archived !== undefined)
    out.push(archivedSql(state.archived, p));
  if (state.plainChatsOnly) out.push("s.session_type = 'chat'");
  // This store keeps no Compare models branch (it creates none, and the migration copies none), so every row is a listed one.
  if (state.id !== undefined) out.push(`s.id = ${idParam(p, state.id)}::text`);
  if (state.status !== undefined) out.push(`s.status = ${p.add(state.status)}`);
  return out;
}

export function paramsSql(
  params: SessionListParams | undefined,
  p: Params,
): string[] {
  if (params === undefined) return [];
  const out: string[] = [];
  // Unfiled: no project, and not an explicit null one (the document store's `$exists: false`).
  if (params.projectFilter?.kind === 'unassigned')
    out.push("(s.project_id IS NULL AND NOT ('project_id' = ANY(s.nulls)))");
  else if (params.projectFilter)
    out.push(`s.project_id = ${idParam(p, params.projectFilter.id)}::text`);
  if (params.startDate) out.push(`s.created_at >= ${p.add(params.startDate)}`);
  if (params.endDate) out.push(`s.created_at <= ${p.add(params.endDate)}`);
  if (params.isSharedFilter !== undefined)
    out.push(`s.is_shared = ${p.add(params.isSharedFilter)}`);
  return out;
}

/** The caller's regex-escaped search as a case-blind substring pattern. */
const likeOf = (escaped: string): string =>
  '%' + likeEscape(unescapeRegex(escaped)) + '%';

/** A title search, or one of the sessions whose content matched. */
export function searchSql(search: SessionSearch, p: Params): string {
  const title = `s.title ILIKE ${p.add(likeOf(search.escaped))}`;
  const ids = oidsOf(search.contentMatchIds ?? []);
  return ids.length ? `(${title} OR s.id = ANY(${p.add(ids)}::text[]))` : title;
}

function ownAgentChatsSql(scope: OwnAgentChats, p: Params): string[] {
  const keys = scope.excludeAgentKeys;
  return [
    'NOT s.is_deleted',
    "s.session_type = 'agent'",
    `s.user_id = ${idParam(p, scope.userId)}::text`,
    // `$nin` matches a row without the field too.
    ...(keys !== null
      ? [
          `(s.agent_key IS NULL OR s.agent_key <> ALL(${p.add([...keys])}::text[]))`,
        ]
      : []),
  ];
}

/** One list's conditions (beside `s.org_id = $1`): its scope, state, parameters and search. */
export function selectionSql(
  sel: SessionSelection,
  p: Params,
  search?: SessionSearch,
): string {
  const parts: string[] = [];
  if ('kind' in sel.scope) {
    parts.push(
      ...ownAgentChatsSql(sel.scope, p),
      ...stateSql(sel.state, p),
      ...paramsSql(sel.params, p),
    );
    if (sel.scope.ownArchived)
      parts.push(archivedSql(sel.scope.ownArchived, p));
  } else {
    parts.push(
      readScopeSql(sel.scope, p),
      ...stateSql(sel.state, p),
      ...paramsSql(sel.params, p),
    );
  }
  if (search) parts.push(searchSql(search, p));
  return `(${parts.join(' AND ')})`;
}

/** The fields no read returns unless it names them (`select: false` on the document store). */
const INTERNAL_FIELDS: readonly string[] = ['sessionType', 'nextSeq'];

const namesInternals = (fields: SessionFields | undefined): boolean =>
  fields !== undefined &&
  !('exclude' in fields) &&
  ('include' in fields ? fields.include : fields.alsoHidden).some((f) =>
    INTERNAL_FIELDS.includes(f),
  );

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  !(v instanceof Date) &&
  !(v instanceof Map);

/** An object or a map (a field the document schema keeps as a map, such as `metadata`). */
const isNested = (
  v: unknown,
): v is Record<string, unknown> | Map<string, unknown> =>
  isObject(v) || v instanceof Map;

const entryOf = (
  v: Record<string, unknown> | Map<string, unknown>,
  k: string,
): unknown => (v instanceof Map ? v.get(k) : v[k]);

/** `{ [k]: inner }`, in the form of `like`: a map stays a map. */
const nestedLike = (
  like: Record<string, unknown> | Map<string, unknown>,
  k: string,
  inner: unknown,
): Record<string, unknown> | Map<string, unknown> =>
  like instanceof Map ? new Map([[k, inner]]) : { [k]: inner };

/**
 * The part of `v` at the dotted path `steps`, inside the objects that lead to it (as the document store projects an
 * embedded field: in a list, each object keeps only that part and anything else in the list goes); undefined when
 * there is none.
 */
function pickPath(v: unknown, steps: readonly string[]): unknown {
  if (steps.length === 0) return v;
  if (Array.isArray(v))
    return (v as unknown[])
      .filter(isNested)
      .map((x) => pickPath(x, steps) ?? {});
  if (!isNested(v)) return undefined;
  const [step, ...rest] = steps as [string, ...string[]];
  const inner = pickPath(entryOf(v, step), rest);
  return inner === undefined ? undefined : nestedLike(v, step, inner);
}

/** `into` with the entries of `part` merged in, one level after another. */
function mergeInto(
  into: Record<string, unknown> | Map<string, unknown>,
  part: Record<string, unknown> | Map<string, unknown>,
): void {
  const entries =
    part instanceof Map ? Array.from(part.entries()) : Object.entries(part);
  for (const [k, v] of entries) {
    const had = entryOf(into, k);
    if (isNested(had) && isNested(v)) mergeInto(had, v);
    else if (into instanceof Map) into.set(k, v);
    else into[k] = v;
  }
}

/** `v` without the dotted path `steps` (in a list, from each object in it); `v` itself is not changed. */
function withoutPath(v: unknown, steps: readonly string[]): unknown {
  if (Array.isArray(v))
    return (v as unknown[]).map((x) =>
      isNested(x) ? withoutPath(x, steps) : x,
    );
  if (!isNested(v)) return v;
  const [step, ...rest] = steps as [string, ...string[]];
  const had = entryOf(v, step);
  if (had === undefined) return v;
  if (v instanceof Map) {
    const out = new Map(v);
    if (rest.length === 0) out.delete(step);
    else out.set(step, withoutPath(had, rest));
    return out;
  }
  const { [step]: _left, ...others } = v;
  return rest.length === 0
    ? others
    : { ...others, [step]: withoutPath(had, rest) };
}

/** A session as a read with `fields` returns it: those named (and the id), all but those, or all and the hidden ones named. */
export function sessionRead(
  row: SessionRow,
  orgId: string,
  shape: { doc: boolean; version: boolean },
  fields: SessionFields | undefined,
): Record<string, unknown> {
  const full = sessionDto(row, orgId, {
    ...shape,
    withInternals: namesInternals(fields),
    named:
      fields === undefined || 'exclude' in fields
        ? []
        : ('include' in fields ? fields.include : fields.alsoHidden).map(
            (f) => f.split('.')[0] as string,
          ),
  }) as unknown as Record<string, unknown>;
  if (fields === undefined) return full;
  if ('include' in fields) {
    const out: Record<string, unknown> = { _id: full._id };
    for (const f of fields.include) {
      const [top, ...rest] = f.split('.') as [string, ...string[]];
      if (full[top] === undefined) continue;
      // a dotted path keeps only that part of the field, as the document store projects it
      const part = rest.length > 0 ? pickPath(full[top], rest) : full[top];
      if (part === undefined) continue;
      const had = out[top];
      if (isNested(had) && isNested(part)) mergeInto(had, part);
      else out[top] = part;
    }
    return out;
  }
  const dropped = new Set(
    'alsoHidden' in fields
      ? INTERNAL_FIELDS.filter((f) => !fields.alsoHidden.includes(f))
      : fields.exclude.filter((f) => !f.includes('.')),
  );
  let out: Record<string, unknown> = Object.fromEntries(
    Object.entries(full).filter(([key]) => !dropped.has(key)),
  );
  if ('exclude' in fields)
    for (const f of fields.exclude)
      if (f.includes('.'))
        out = withoutPath(out, f.split('.')) as Record<string, unknown>;
  return out;
}

const rowsOf = (
  rows: SessionRow[],
  orgId: string,
  fields: SessionFields | undefined,
): Array<Record<string, unknown>> =>
  rows.map((r) => sessionRead(r, orgId, LEAN, fields));

/** A list's scope names the org it reads; the unit runs as that org. */
const assertSelectionOrg = (k: PgKernelTx, sel: SessionSelection): void =>
  assertOrg(k, sel.scope.orgId);

const PAGE =
  SQL(`/* pipeshub:conversation.scoped_page */ SELECT @{S} FROM conversation.chat_sessions s
  WHERE s.org_id = $1 AND @{WHERE} ORDER BY @{ORDER} OFFSET @{OFF} LIMIT @{LIM}`);
const COUNT = `/* pipeshub:conversation.scoped_count */ SELECT count(*)::int AS n FROM (SELECT 1 FROM conversation.chat_sessions s
  WHERE s.org_id = $1 AND @{WHERE} LIMIT @{CAP}) c`;

async function page(
  k: PgKernelTx,
  where: (p: Params) => string,
  q: { sort: Record<string, 1 | -1>; skip: number; limit: number },
): Promise<SessionRow[]> {
  const p = new Params();
  p.add(k.orgId);
  const text = fill(PAGE, {
    WHERE: where(p),
    ORDER: orderBy(q.sort, 's.'),
    OFF: p.add(Math.max(0, q.skip)),
    LIM: p.add(limitOf(q.limit)),
  });
  return (await k.query<SessionRow>(text, p.values)).rows;
}

async function count(
  k: PgKernelTx,
  where: (p: Params) => string,
  cap?: number,
): Promise<number> {
  const p = new Params();
  p.add(k.orgId);
  const text = fill(COUNT, { WHERE: where(p), CAP: p.add(cap ?? null) });
  const { rows } = await k.query<{ n: number }>(text, p.values);
  return rows[0]?.n ?? 0;
}

export function listSelected(
  q: SelectedPageQuery,
): Promise<Array<Record<string, unknown>>> {
  return inUnit(undefined, { write: false }, async (k) => {
    assertSelectionOrg(k, q.selection);
    const base = (p: Params): string => selectionSql(q.selection, p, q.search);
    if (q.pinnedFirst === undefined)
      return rowsOf(await page(k, base, q), k.orgId, q.fields);
    // Rows `skip` to `skip + limit` with the caller's pinned ones first, each part in `sort` order: what one sort with
    // the pin as its first key returns, for a pin that is the caller's alone.
    const { userId, ownPinIds } = q.pinnedFirst;
    const pinned = (p: Params): string =>
      `${base(p)} AND ((s.is_pinned AND s.user_id = ${idParam(p, userId)}::text) OR s.id = ANY(${idsParam(p, ownPinIds)}))`;
    const pinnedRows = await page(k, pinned, {
      sort: q.sort,
      skip: 0,
      limit: LIST_COUNT_CAP,
    });
    const head = pinnedRows.slice(q.skip, q.skip + q.limit);
    if (head.length === q.limit) return rowsOf(head, k.orgId, q.fields);
    const pinnedIds = pinnedRows.map((r) => r.id);
    const rest = await page(
      k,
      (p) =>
        pinnedIds.length
          ? `${base(p)} AND NOT (s.id = ANY(${p.add(pinnedIds)}::text[]))`
          : base(p),
      {
        sort: q.sort,
        skip: Math.max(0, q.skip - pinnedRows.length),
        limit: q.limit - head.length,
      },
    );
    return rowsOf([...head, ...rest], k.orgId, q.fields);
  });
}

export function countSelected(
  selection: SessionSelection,
  search: SessionSearch | undefined,
  cap: number | undefined,
): Promise<number> {
  return inUnit(undefined, { write: false }, (k) => {
    assertSelectionOrg(k, selection);
    return count(k, (p) => selectionSql(selection, p, search), cap);
  });
}

// ---- content search

const OWN_IN = `/* pipeshub:conversation.own_sessions_in */ SELECT s.id FROM conversation.chat_sessions s
  WHERE s.org_id = $1 AND s.user_id = $2::text AND @{WITHIN}
  ORDER BY s.last_activity_at DESC NULLS LAST, s.id DESC LIMIT @{LIM}`;
// A row with no author is the owner's: only the owner added turns before authorship was stored. Tool output never matches.
const MATCHED_SESSIONS = `/* pipeshub:conversation.matched_sessions */ SELECT DISTINCT m.session_id FROM conversation.chat_messages m
  WHERE m.org_id = $1 AND m.session_id = ANY($2::text[]) AND (m.author_user_id IS NULL OR m.author_user_id = $3::text)
    AND (m.requested_by IS NULL OR m.requested_by = $3::text) AND m.message_type NOT IN ('tool_call', 'bot_response', 'error')
    AND m.content ILIKE $4 AND m.removed_at IS NULL LIMIT $5`;
const MATCHED_ANSWERS = `/* pipeshub:conversation.matched_answers */ SELECT m.id, m.session_id, m.message_type, m.requested_by,
    m.label_ver, m.content, m.parts FROM conversation.chat_messages m
  WHERE m.org_id = $1 AND m.session_id = ANY($2::text[]) AND (m.author_user_id IS NULL OR m.author_user_id = $3::text)
    AND (m.requested_by IS NULL OR m.requested_by = $3::text) AND m.message_type IN ('bot_response', 'error')
    AND m.content ILIKE $4 AND m.removed_at IS NULL ORDER BY m.id DESC LIMIT $5`;

export function contentMatchCandidates(q: {
  orgId: string;
  ownerId: string;
  escapedSearch: string;
  within?: readonly SessionSelection[];
  limit: number;
  answersChecked: number;
}): Promise<ContentMatchCandidates | null> {
  const owner = oidOf(q.ownerId);
  // A search within no list at all finds nothing; with no `within`, it searches every chat of the owner.
  if (!owner || q.within?.length === 0) return Promise.resolve(null);
  return inUnit(undefined, { write: false }, async (k) => {
    assertOrg(k, q.orgId);
    const p = new Params();
    p.add(k.orgId);
    p.add(owner);
    const within = q.within
      ? `(${q.within.map((sel) => selectionSql(sel, p)).join(' OR ')})`
      : 'TRUE';
    const own = (
      await k.query<{ id: string }>(
        fill(OWN_IN, { WITHIN: within, LIM: p.add(limitOf(q.limit)) }),
        p.values,
      )
    ).rows.map((r) => r.id);
    if (own.length === 0) return null;
    const like = likeOf(q.escapedSearch);
    const sessions = await k.query<{ session_id: string }>(MATCHED_SESSIONS, [
      k.orgId,
      own,
      owner,
      like,
      q.limit + 1,
    ]);
    const answers = await k.query<{
      id: string;
      session_id: string;
      message_type: string;
      requested_by: string | null;
      label_ver: string | null;
      content: string;
      parts: unknown[] | null;
    }>(MATCHED_ANSWERS, [k.orgId, own, owner, like, limitOf(q.answersChecked)]);
    return {
      sessionIds: sessions.rows.map((r) => r.session_id),
      answers: answers.rows.map((r): ContentMatchAnswer => ({
        _id: r.id,
        sessionId: r.session_id,
        messageType: r.message_type,
        ...(r.requested_by !== null && { requestedBy: r.requested_by }),
        ...(r.label_ver !== null && { labelVer: r.label_ver }),
        content: r.content,
        ...(r.parts !== null && { parts: r.parts }),
      })),
    };
  });
}

// An archived one only where the archive opens it (its owner, and people an assistant chat is shared with).
const TITLES_IN = `/* pipeshub:conversation.titles_in */ SELECT s.id, s.title, s.session_type, s.agent_key, s.project_id, s.is_archived
  FROM conversation.chat_sessions s WHERE s.org_id = $1 AND @{SCOPE} AND s.id = ANY(@{IDS})
    AND (NOT s.is_archived OR s.user_id = @{USER}::text OR (s.session_type <> 'agent' AND @{MEMBER}))`;

export function listTitlesIn(
  scope: SessionReadScope,
  ids: readonly string[],
  userId: string,
): Promise<VisibleSummaryRow[]> {
  const want = [...new Set(oidsOf(ids.filter(Boolean)))];
  if (!want.length) return Promise.resolve([]);
  return inUnit(undefined, { write: false }, async (k) => {
    assertOrg(k, scope.orgId);
    const p = new Params();
    p.add(k.orgId);
    const text = fill(TITLES_IN, {
      SCOPE: readScopeSql(scope, p),
      IDS: idsParam(p, want),
      USER: idParam(p, userId),
      MEMBER: memberOf(p, userId),
    });
    const { rows } = await k.query<{
      id: string;
      title: string | null;
      session_type: 'chat' | 'agent';
      agent_key: string | null;
      project_id: string | null;
      is_archived: boolean;
    }>(text, p.values);
    return rows.map((r) => ({
      _id: r.id,
      ...(r.title !== null && { title: r.title }),
      sessionType: r.session_type,
      ...(r.agent_key !== null && { agentKey: r.agent_key }),
      ...(r.project_id !== null && { projectId: r.project_id }),
      isArchived: r.is_archived,
    }));
  });
}

// ---- one conversation

/** A `SessionRef` as conditions (beside `s.org_id = $1`). */
export function refSql(ref: SessionRef, p: Params): string {
  const parts: string[] = [];
  if (ref.condition) parts.push(conditionSql(ref.condition, p));
  parts.push(`s.id = ${idParam(p, ref.id)}::text`);
  if (ref.userId !== undefined)
    parts.push(`s.user_id = ${idParam(p, ref.userId)}::text`);
  if (ref.live !== false) parts.push('NOT s.is_deleted');
  if (ref.archived === false || ref.archived === 'notTrue')
    parts.push('NOT s.is_archived');
  if (ref.agentKey !== undefined)
    parts.push(`s.agent_key = ${p.add(ref.agentKey)}`);
  if (ref.kind) parts.push(kindRefSql(ref.kind, p));
  return parts.join(' AND ');
}

const FIND_REF =
  SQL(`/* pipeshub:conversation.find_ref */ SELECT @{S} FROM conversation.chat_sessions s
  WHERE s.org_id = $1 AND @{WHERE}`);

async function findRef(
  k: PgKernelTx,
  ref: SessionRef,
): Promise<SessionRow | undefined> {
  if (ref.orgId !== undefined) assertOrg(k, ref.orgId);
  const p = new Params();
  p.add(k.orgId);
  const { rows } = await k.query<SessionRow>(
    fill(FIND_REF, { WHERE: refSql(ref, p) }),
    p.values,
  );
  return rows[0];
}

export function findSession(
  ref: SessionRef,
  opts: { fields?: SessionFields; tx?: Tx } = {},
): Promise<ChatSessionDto | null> {
  if (!oidOf(ref.id)) return Promise.resolve(null);
  return inUnit(opts.tx, { write: false }, async (k) => {
    const row = await findRef(k, ref);
    return row
      ? (sessionRead(
          row,
          k.orgId,
          DOC,
          opts.fields,
        ) as unknown as ChatSessionDto)
      : null;
  });
}

/** What a conversation's detail reads before its rows (`_id` included); the newest saved failure only. */
const DETAIL_KEYS = [
  '_id',
  'orgId',
  'title',
  'initiator',
  'createdAt',
  'isShared',
  'sharedWith',
  'status',
  'failReason',
  'conversationErrors',
  'failedRunBy',
  'modelInfo',
  'projectId',
  'projectVisibility',
  'metadata',
  'rev',
] as const;

export function findSessionDetail(
  ref: SessionRef,
  opts: { withAgentKey: boolean },
): Promise<ChatSessionDto | null> {
  if (!oidOf(ref.id)) return Promise.resolve(null);
  return inUnit(undefined, { write: false }, async (k) => {
    const row = await findRef(k, ref);
    if (!row) return null;
    const out = sessionRead(row, k.orgId, LEAN, {
      include: [...DETAIL_KEYS, ...(opts.withAgentKey ? ['agentKey'] : [])],
    });
    // The newest saved failure tells whose run `failReason` is from.
    if (Array.isArray(out.conversationErrors))
      out.conversationErrors = out.conversationErrors.slice(-1);
    return out as unknown as ChatSessionDto;
  });
}

type ColumnKind = 'value' | 'text' | 'id' | 'epoch' | 'time' | 'json';

/** The session fields a patch may name, by column. A field this store does not keep is refused, never dropped. */
const PATCH_COLUMNS: Record<string, { col: string; kind: ColumnKind }> = {
  title: { col: 'title', kind: 'text' },
  isShared: { col: 'is_shared', kind: 'value' },
  shareLink: { col: 'share_link', kind: 'text' },
  isDeleted: { col: 'is_deleted', kind: 'value' },
  deletedBy: { col: 'deleted_by', kind: 'id' },
  isArchived: { col: 'is_archived', kind: 'value' },
  archivedBy: { col: 'archived_by', kind: 'id' },
  isPinned: { col: 'is_pinned', kind: 'value' },
  lastActivityAt: { col: 'last_activity_at', kind: 'epoch' },
  status: { col: 'status', kind: 'value' },
  failReason: { col: 'fail_reason', kind: 'text' },
  failedRunBy: { col: 'failed_run_by', kind: 'id' },
  projectId: { col: 'project_id', kind: 'id' },
  projectVisibility: { col: 'project_visibility', kind: 'value' },
  projectVisibleAt: { col: 'project_visible_at', kind: 'time' },
  metadata: { col: 'metadata', kind: 'json' },
};

/** What a removed field reads as on this store: a flag is false, anything else is NULL. */
const UNSET_FLAGS = new Set([
  'isShared',
  'isDeleted',
  'isArchived',
  'isPinned',
]);

/** Whether a patched field (or dotted path) is one a build's schema adds, kept in `ext`. */
const inExt = (field: string): boolean =>
  !(field in PATCH_COLUMNS) &&
  field !== 'sharedWith' &&
  isExtensionField('session', field.split('.')[0] as string);

const notKept = (field: string): Error =>
  new Error(
    `The session field ${field} is not kept on the PostgreSQL document store`,
  );

const columnOf = (field: string): { col: string; kind: ColumnKind } => {
  const spec = PATCH_COLUMNS[field];
  if (!spec) throw notKept(field);
  return spec;
};

const timeOf = (v: unknown): Date =>
  v instanceof Date ? v : new Date(v as string | number);

function valueSql(field: string, v: unknown, p: Params): string {
  const { col, kind } = columnOf(field);
  if (v === null) return 'NULL';
  switch (kind) {
    case 'id':
      // A malformed id is kept as given, for the column's own check to refuse.
      return `${p.add(oidOf(v) ?? (typeof v === 'string' ? v : ''))}::text`;
    case 'epoch':
      return p.add(new Date(Number(v)));
    case 'time':
      return p.add(timeOf(v));
    case 'json':
      return `${p.add(JSON.stringify(v instanceof Map ? Object.fromEntries(v) : v))}::jsonb`;
    case 'text':
      return p.add(
        typeof v === 'string' ? stripNul(v, 'conversation', col) : v,
      );
    case 'value':
      return p.add(v);
  }
}

/** The `SET` items of a patch, and the member list when it replaces one. */
function patchSet(
  patch: SessionPatch,
  p: Params,
): { set: string[]; shareRows?: readonly unknown[] } {
  const merged = mergePatches(patch);
  const ext = NO_EXT_WRITE();
  for (const [field, v] of Object.entries(merged.addToSet ?? {})) {
    if (!inExt(field)) throw notKept(field);
    ext.addToSet.push([field, v]);
  }
  for (const [field, v] of Object.entries(merged.pull ?? {})) {
    if (!inExt(field)) throw notKept(field);
    ext.pull.push([field, v]);
  }
  const set: string[] = [];
  let shareRows: readonly unknown[] | undefined;
  let archivist: 'null' | 'value' | 'removed' | undefined;
  for (const [field, v] of Object.entries(merged.set ?? {})) {
    // The document store drops a field set to undefined from the update.
    if (v === undefined) continue;
    if (inExt(field)) {
      ext.set.push([field, v]);
      continue;
    }
    if (field === 'sharedWith') {
      shareRows = (v as readonly unknown[] | null) ?? [];
      continue;
    }
    set.push(`${columnOf(field).col} = ${valueSql(field, v, p)}`);
    if (field === 'archivedBy') archivist = v === null ? 'null' : 'value';
  }
  for (const field of merged.unset ?? []) {
    if (inExt(field)) {
      ext.unset.push(field);
      continue;
    }
    if (field === 'sharedWith') {
      shareRows = [];
      continue;
    }
    set.push(
      `${columnOf(field).col} = ${UNSET_FLAGS.has(field) ? 'FALSE' : 'NULL'}`,
    );
    if (field === 'archivedBy') archivist = 'removed';
  }
  for (const [field, n] of Object.entries(merged.inc ?? {})) {
    if (inExt(field)) {
      ext.inc.push([field, n]);
      continue;
    }
    if (field !== 'rev') throw notKept(field);
    set.push(`rev = s.rev + ${p.add(n)}::int`);
  }
  const after = extAfter('s.ext', ext, p);
  if (after !== undefined) set.push(`ext = ${after}`);
  // An archivist set to null is an explicit null, which reads back as null; a value or a removal drops it.
  if (archivist === 'null')
    set.push(
      "nulls = CASE WHEN 'archived_by' = ANY(s.nulls) THEN s.nulls ELSE array_append(s.nulls, 'archived_by') END",
    );
  else if (archivist !== undefined)
    set.push("nulls = array_remove(s.nulls, 'archived_by')");
  return { set, shareRows };
}

const UPDATE_REF = `/* pipeshub:conversation.update_ref */ UPDATE conversation.chat_sessions s
  SET @{SET} updated_at = @{NOW} WHERE s.org_id = $1 AND @{WHERE} RETURNING s.id`;
const SESSION_BY_ID =
  SQL(`/* pipeshub:conversation.session_after_write */ SELECT @{S} FROM conversation.chat_sessions s
  WHERE s.org_id = $1 AND s.id = $2::text`);

/** Applies a patch to the session `ref` names; the row as saved, null when none matched. */
export async function updateRef(
  k: PgKernelTx,
  ref: SessionRef,
  patch: SessionPatch,
  opts: { timestamps?: boolean } = {},
): Promise<ChatSessionDto | null> {
  if (ref.orgId !== undefined) assertOrg(k, ref.orgId);
  const p = new Params();
  p.add(k.orgId);
  const { set, shareRows } = patchSet(patch, p);
  const text = fill(UPDATE_REF, {
    SET: set.map((c) => `${c},`).join(' '),
    NOW: opts.timestamps === false ? 's.updated_at' : p.add(new Date()),
    WHERE: refSql(ref, p),
  });
  const { rows } = await k.query<{ id: string }>(text, p.values);
  const id = rows[0]?.id;
  if (!id) return null;
  if (shareRows) await writeShareRows(k, id, shareRows);
  const { rows: after } = await k.query<SessionRow>(SESSION_BY_ID, [
    k.orgId,
    id,
  ]);
  return after[0] ? sessionDto(after[0], k.orgId, DOC) : null;
}

export function updateSession(
  ref: SessionRef,
  patch: SessionPatch,
  // `json` changes nothing here: PostgreSQL rows are already plain.
  opts: {
    tx?: Tx;
    runValidators?: boolean;
    timestamps?: boolean;
    json?: boolean;
  } = {},
): Promise<ChatSessionDto | null> {
  if (!oidOf(ref.id)) return Promise.resolve(null);
  return inUnit(opts.tx, { write: true }, (k) =>
    updateRef(k, ref, patch, { timestamps: opts.timestamps }),
  );
}

/** Renames one conversation a guard granted and moves its `rev` (readers learn of a rename by it); the row as saved. */
export function renameSession(
  ref: SessionRef,
  title: string,
  tx?: Tx,
): Promise<ChatSessionDto | null> {
  // A rename is no activity: the chat keeps its `updatedAt`.
  return updateSession(
    ref,
    { set: { title }, inc: { rev: 1 } },
    { tx, timestamps: false },
  );
}

/** How many `conversationErrors` a session keeps, newest last. */
const MAX_CONVERSATION_ERRORS = 50;

/** An entry of `conversationErrors` as the document schema stores it: its own id, ids as hex, the time as ISO text. */
function storedError(e: unknown): Record<string, unknown> {
  const x = e as Record<string, unknown>;
  const present = (v: unknown): boolean => v !== undefined && v !== null;
  const metadata: unknown =
    x.metadata instanceof Map ? Object.fromEntries(x.metadata) : x.metadata;
  return stripNul(
    {
      _id: oidOf(x._id) ?? newObjectId(),
      message: x.message,
      ...(present(x.errorType) && { errorType: x.errorType }),
      timestamp: (present(x.timestamp)
        ? timeOf(x.timestamp)
        : new Date()
      ).toISOString(),
      ...(present(x.messageId) && { messageId: String(x.messageId) }),
      ...(present(x.stack) && { stack: x.stack }),
      ...(present(metadata) && { metadata }),
      ...(present(x.requestedBy) && { requestedBy: String(x.requestedBy) }),
    },
    'conversation',
    'conversation_errors',
  );
}

const TURN_PATCH = `/* pipeshub:conversation.patch_turn */ UPDATE conversation.chat_sessions s SET @{SET} updated_at = @{NOW}
  WHERE s.org_id = $1 AND s.id = $2::text AND NOT s.is_deleted AND @{COND}`;
// Appends to the list and keeps its newest entries, as `$push` with `$slice` does.
const KEEP_NEWEST_ERRORS = `(SELECT COALESCE(jsonb_agg(kept.e ORDER BY kept.i), '[]'::jsonb) FROM (
    SELECT x.e, x.i FROM jsonb_array_elements(s.conversation_errors || @{ADD}::jsonb) WITH ORDINALITY AS x(e, i)
    ORDER BY x.i DESC LIMIT @{KEEP}) kept)`;

/**
 * The terminal write of a turn: only the fields the turn changed, conditional on the session still being live and,
 * with a lease, on this run still holding it. False when nothing matched.
 */
export function patchTurnSession(
  sessionId: string,
  patch: TurnSessionPatch,
  condition?: SessionCondition,
  tx?: Tx,
): Promise<boolean> {
  const id = oidOf(sessionId);
  if (!id) return Promise.resolve(false);
  return inUnit(tx, { write: true }, async (k) => {
    const p = new Params();
    p.add(k.orgId);
    p.add(id);
    const set: string[] = [];
    if (patch.title !== undefined)
      set.push(
        `title = ${p.add(stripNul(patch.title, 'conversation', 'title'))}`,
      );
    set.push(`last_activity_at = ${p.add(new Date(patch.lastActivityAt))}`);
    if (patch.status !== undefined) set.push(`status = ${p.add(patch.status)}`);
    if (patch.failReason !== undefined)
      set.push(`fail_reason = ${p.add(patch.failReason)}`);
    else if (patch.clearFailReason) set.push('fail_reason = NULL');
    if (patch.failedRunBy !== undefined)
      set.push(`failed_run_by = ${idParam(p, patch.failedRunBy)}::text`);
    if (patch.modelInfo && Object.keys(patch.modelInfo).length > 0)
      set.push(
        `model_info = s.model_info || ${p.add(JSON.stringify(patch.modelInfo))}::jsonb`,
      );
    if (patch.error !== undefined)
      set.push(
        'conversation_errors = ' +
          fill(KEEP_NEWEST_ERRORS, {
            ADD: p.add(JSON.stringify([storedError(patch.error)])),
            KEEP: p.add(MAX_CONVERSATION_ERRORS),
          }),
      );
    const text = fill(TURN_PATCH, {
      SET: set.map((c) => `${c},`).join(' '),
      NOW: p.add(new Date()),
      COND: condition ? conditionSql(condition, p) : 'TRUE',
    });
    const r = await k.query(text, p.values);
    return (r.rowCount ?? 0) > 0;
  });
}

const RESERVE_REF = `/* pipeshub:conversation.reserve_run_ref */ WITH prev AS (
    SELECT s.id, s.status FROM conversation.chat_sessions s WHERE s.org_id = $1 AND @{WHERE} FOR UPDATE OF s)
  UPDATE conversation.chat_sessions s SET status = @{LIVE}, last_activity_at = @{NOW}, active_run_id = @{RUN}, updated_at = @{NOW}
    FROM prev
   WHERE s.org_id = $1 AND s.id = prev.id
     AND (prev.status IS DISTINCT FROM @{LIVE} OR s.last_activity_at IS NULL OR s.last_activity_at <= @{STALE})
  RETURNING s.id, prev.status AS previous`;
const SEEN_REF = `/* pipeshub:conversation.run_ref_visible */ SELECT 1 FROM conversation.chat_sessions s WHERE s.org_id = $1 AND @{WHERE}`;

/**
 * Claims the session `ref` names for a new run, as the repository's `reserveRun` does: one atomic write, a short wait
 * while another run is going, then a conflict. Always in a unit of its own, never a turn's.
 */
export async function reserveRunOn(
  ref: SessionRef,
  settleMs: number,
): Promise<RunReservation | null> {
  if (!oidOf(ref.id)) return null;
  const deadline = Date.now() + settleMs;
  const runId = randomUUID();
  for (;;) {
    const now = Date.now();
    const outcome = await inUnit(
      undefined,
      { write: true, fresh: true },
      async (k) => {
        if (ref.orgId !== undefined) assertOrg(k, ref.orgId);
        const p = new Params();
        p.add(k.orgId);
        const where = refSql(ref, p);
        const live = p.add(LIVE);
        const at = p.add(new Date(now));
        const text = fill(RESERVE_REF, {
          WHERE: where,
          LIVE: live,
          NOW: at,
          RUN: p.add(runId),
          STALE: p.add(new Date(now - ACTIVE_RUN_WINDOW_MS)),
        });
        const { rows } = await k.query<{ id: string; previous: string | null }>(
          text,
          p.values,
        );
        if (rows[0]) {
          const was = rows[0].previous ?? CONVERSATION_STATUS.COMPLETE;
          return {
            sessionId: rows[0].id,
            runId,
            previousStatus: was === LIVE ? CONVERSATION_STATUS.FAILED : was,
          };
        }
        const q = new Params();
        q.add(k.orgId);
        const seen = await k.query(
          fill(SEEN_REF, { WHERE: refSql(ref, q) }),
          q.values,
        );
        return seen.rowCount ? ('busy' as const) : null;
      },
    );
    if (outcome === null) return null;
    if (outcome !== 'busy') return outcome;
    if (Date.now() >= deadline) {
      throw new ConflictError(
        'A response is still being generated for this conversation. Wait for it to finish, or stop it, then send your message again.',
      );
    }
    await new Promise((resolve) => setTimeout(resolve, ACTIVE_RUN_POLL_MS));
  }
}

// ---- archives

const ARCHIVE_SEARCH =
  SQL(`/* pipeshub:conversation.archive_search */ SELECT @{S},
    CASE WHEN s.session_type = 'agent' THEN 'agent' ELSE 'assistant' END AS source
  FROM conversation.chat_sessions s WHERE s.org_id = $1 AND (@{ASSISTANT} OR @{AGENT})
  ORDER BY s.last_activity_at DESC NULLS LAST, s.id DESC OFFSET @{OFF} LIMIT @{LIM}`);

/** Archived chats and agent chats matching a search, merged (`source` tells which), with a count of each. */
export function searchArchivedSelected(q: {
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
  return inUnit(undefined, { write: false }, async (k) => {
    assertSelectionOrg(k, q.assistant);
    assertSelectionOrg(k, q.agent);
    const p = new Params();
    p.add(k.orgId);
    const text = fill(ARCHIVE_SEARCH, {
      ASSISTANT: selectionSql(q.assistant, p, q.search),
      AGENT: selectionSql(q.agent, p, q.search),
      OFF: p.add(Math.max(0, q.skip)),
      LIM: p.add(limitOf(q.limit)),
    });
    const { rows } = await k.query<SessionRow & { source: string }>(
      text,
      p.values,
    );
    const assistantCount = await count(k, (c) =>
      selectionSql(q.assistant, c, q.search),
    );
    const agentCount = await count(k, (c) =>
      selectionSql(q.agent, c, q.search),
    );
    return {
      rows: rows.map((r) => {
        // `source` is the pipeline's own field: it stays unless the field list names others only.
        const read = sessionRead(r, k.orgId, LEAN, q.fields);
        if (!('include' in q.fields) || q.fields.include.includes('source'))
          read.source = r.source;
        return read;
      }),
      assistantCount,
      agentCount,
    };
  });
}

const AGENT_GROUP_COUNT = `/* pipeshub:conversation.archived_agent_group_count */ SELECT count(DISTINCT s.agent_key)::int AS n
  FROM conversation.chat_sessions s WHERE s.org_id = $1 AND @{WHERE}`;
const AGENT_GROUPS = `/* pipeshub:conversation.archived_agent_groups */ SELECT s.agent_key, count(*)::int AS total
  FROM conversation.chat_sessions s WHERE s.org_id = $1 AND @{WHERE}
  GROUP BY s.agent_key ORDER BY max(s.last_activity_at) DESC NULLS LAST, s.agent_key OFFSET @{OFF} LIMIT @{LIM}`;
const AGENT_GROUP_ROWS =
  SQL(`/* pipeshub:conversation.archived_agent_group_rows */ SELECT g.* FROM (
    SELECT @{S}, row_number() OVER (PARTITION BY s.agent_key ORDER BY s.last_activity_at DESC NULLS LAST, s.id DESC) AS place
    FROM conversation.chat_sessions s WHERE s.org_id = $1 AND @{WHERE} AND s.agent_key = ANY(@{KEYS}::text[])) g
  WHERE g.place <= @{PER} ORDER BY g.place`);

/** The caller's own archived agent chats grouped by agent: one page of agents, each with its newest chats. */
export function listArchivedAgentGroupsOf(q: {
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
  return inUnit(undefined, { write: false }, async (k) => {
    assertOrg(k, q.orgId);
    const where = (p: Params): string =>
      [
        `s.user_id = ${idParam(p, q.userId)}::text`,
        archivedSql(q.archived, p),
        'NOT s.is_deleted',
        "s.session_type = 'agent'",
        ...(q.excludeAgentKeys !== null
          ? [
              `(s.agent_key IS NULL OR s.agent_key <> ALL(${p.add([...q.excludeAgentKeys])}::text[]))`,
            ]
          : []),
        ...(q.ownArchived ? [archivedSql(q.ownArchived, p)] : []),
      ].join(' AND ');
    const c = new Params();
    c.add(k.orgId);
    const total = await k.query<{ n: number }>(
      fill(AGENT_GROUP_COUNT, { WHERE: where(c) }),
      c.values,
    );
    const g = new Params();
    g.add(k.orgId);
    const groups = await k.query<{ agent_key: string; total: number }>(
      fill(AGENT_GROUPS, {
        WHERE: where(g),
        OFF: g.add(Math.max(0, q.agentSkip)),
        LIM: g.add(limitOf(q.agentLimit)),
      }),
      g.values,
    );
    const keys = groups.rows.map((r) => r.agent_key);
    const byAgent = new Map<string, Array<Record<string, unknown>>>();
    if (keys.length && q.chatsPerAgent > 0) {
      const r = new Params();
      r.add(k.orgId);
      const rows = await k.query<SessionRow>(
        fill(AGENT_GROUP_ROWS, {
          WHERE: where(r),
          KEYS: r.add(keys),
          PER: r.add(q.chatsPerAgent),
        }),
        r.values,
      );
      for (const row of rows.rows) {
        const key = row.agent_key ?? '';
        const list = byAgent.get(key) ?? [];
        list.push(sessionRead(row, k.orgId, LEAN, q.fields));
        byAgent.set(key, list);
      }
    }
    return {
      groups: groups.rows.map((row) => ({
        agentKey: row.agent_key,
        conversations: byAgent.get(row.agent_key) ?? [],
        totalCount: row.total,
      })),
      totalAgentCount: total.rows[0]?.n ?? 0,
    };
  });
}

// ---- a project's conversations

const PROJECT_PAGE =
  SQL(`/* pipeshub:conversation.project_sessions */ SELECT @{S} FROM conversation.chat_sessions s
  WHERE s.org_id = $1 AND @{SCOPE} AND s.project_id = @{PROJECT}::text
  ORDER BY s.last_activity_at DESC NULLS LAST, s.id DESC OFFSET @{OFF} LIMIT @{LIM}`);
const PROJECT_COUNTS = `/* pipeshub:conversation.project_session_counts */ SELECT s.project_id, count(*)::int AS n
  FROM conversation.chat_sessions s WHERE s.org_id = $1 AND @{SCOPE} AND s.project_id = ANY(@{PROJECTS})
  GROUP BY s.project_id`;

/** The live conversations of one project that `scope` reaches, newest activity first, and how many. */
export function listProjectSessions(q: {
  scope: SessionReadScope;
  projectId: string;
  skip: number;
  limit: number;
  fields: SessionFields;
}): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  return inUnit(undefined, { write: false }, async (k) => {
    assertOrg(k, q.scope.orgId);
    const where = (p: Params): string =>
      `${readScopeSql(q.scope, p)} AND s.project_id = ${idParam(p, q.projectId)}::text`;
    const p = new Params();
    p.add(k.orgId);
    const text = fill(PROJECT_PAGE, {
      SCOPE: readScopeSql(q.scope, p),
      PROJECT: idParam(p, q.projectId),
      OFF: p.add(Math.max(0, q.skip)),
      LIM: p.add(limitOf(q.limit)),
    });
    const { rows } = await k.query<SessionRow>(text, p.values);
    return {
      rows: rowsOf(rows, k.orgId, q.fields),
      total: await count(k, where),
    };
  });
}

/** How many conversations of each project `scope` reaches. */
export function countProjectSessionsIn(
  scope: SessionReadScope,
  projectIds: readonly string[],
): Promise<Map<string, number>> {
  if (projectIds.length === 0)
    return Promise.resolve(new Map<string, number>());
  return inUnit(undefined, { write: false }, async (k) => {
    assertOrg(k, scope.orgId);
    const p = new Params();
    p.add(k.orgId);
    const { rows } = await k.query<{ project_id: string; n: number }>(
      fill(PROJECT_COUNTS, {
        SCOPE: readScopeSql(scope, p),
        PROJECTS: idsParam(p, projectIds),
      }),
      p.values,
    );
    return new Map<string, number>(rows.map((r) => [r.project_id, r.n]));
  });
}

const PROJECT_SESSION_IDS = `/* pipeshub:conversation.project_session_ids */ SELECT s.id FROM conversation.chat_sessions s
  WHERE s.org_id = $1 AND s.project_id = $2::text`;

/** The ids of every conversation filed under a project, deleted or not. */
export function listSessionIdsOfProject(projectId: string): Promise<string[]> {
  const id = oidOf(projectId);
  if (!id) return Promise.resolve([]);
  return inUnit(undefined, { write: false }, async (k) => {
    const { rows } = await k.query<{ id: string }>(PROJECT_SESSION_IDS, [
      k.orgId,
      id,
    ]);
    return rows.map((r) => r.id);
  });
}

const PATCH_MANY = `/* pipeshub:conversation.patch_sessions */ UPDATE conversation.chat_sessions s SET @{SET} updated_at = @{NOW}
  WHERE s.org_id = $1 AND s.id = ANY(@{IDS})`;

/** Applies one patch to several conversations by id. */
export function patchSessions(
  ids: readonly string[],
  patch: SessionPatch,
): Promise<void> {
  const want = oidsOf(ids);
  if (!want.length) return Promise.resolve();
  return inUnit(undefined, { write: true }, async (k) => {
    const p = new Params();
    p.add(k.orgId);
    const { set, shareRows } = patchSet(patch, p);
    if (shareRows)
      throw new Error('A member list is written one conversation at a time');
    await k.query(
      fill(PATCH_MANY, {
        SET: set.map((c) => `${c},`).join(' '),
        NOW: p.add(new Date()),
        IDS: idsParam(p, want),
      }),
      p.values,
    );
  });
}

/**
 * Soft-deletes one live agent chat of the org: found first, then `beforeDelete` (a throw keeps the chat), then the
 * flags written. `beforeDelete` runs outside any transaction of this store, as on the document store. Null when there
 * is none; a malformed id matches nothing.
 */
export async function softDeleteAgentChat(
  q: { id: string; agentKey: string; orgId: string },
  userId: string,
  beforeDelete?: () => Promise<void>,
): Promise<ChatSessionDto | null> {
  if (!oidOf(q.id)) return null;
  const ref: SessionRef = {
    id: q.id,
    orgId: q.orgId,
    agentKey: q.agentKey,
    kind: { kind: 'agent' },
  };
  const found = await inUnit(undefined, { write: false }, (k) =>
    findRef(k, ref),
  );
  if (!found) return null;
  await beforeDelete?.();
  // The document store saves the copy it found, by id alone.
  return inUnit(undefined, { write: true }, (k) =>
    updateRef(
      k,
      { id: q.id, orgId: q.orgId, live: false },
      {
        set: { isDeleted: true, deletedBy: userId, lastActivityAt: Date.now() },
      },
    ),
  );
}
