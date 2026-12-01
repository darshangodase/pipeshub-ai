/**
 * Store-neutral descriptions of which sessions a request may reach and what a write changes, built by the conversation
 * guards and the extension points and compiled by each store into its own query (`scoped/mongo.ts`, `scoped/pg.ts`).
 *
 * The default edition's parts are typed here. An edition that reaches sessions in other ways (or writes fields of its
 * own) puts what its compilers need under `edition`, which nothing else reads, and registers a compiler per store
 * (`registerEditionCompilers`). A store that has no compiler for an edition part refuses the call rather than drop it.
 */

/** Which kind of session a read reaches; `any` spans chats and agent chats (a project's conversations). */
export interface ScopeTarget {
  readonly kind: 'chat' | 'agent' | 'any';
  /** Agent chats: the agent; required for `agent`. */
  readonly agentKey?: string;
}

/** The sessions one caller may read: their own, those shared with them by a share row, and those shared to their projects. */
export interface SessionReadScope {
  readonly orgId: string;
  readonly userId: string;
  readonly target: ScopeTarget;
  readonly owned: boolean;
  readonly shared: boolean;
  /** With `shared`: also the sessions a share row names the caller in (while the session is shared); false keeps projects only. */
  readonly shareRows: boolean;
  /** With `shared`: projects whose shared sessions the caller can see. */
  readonly projectIds: readonly string[];
  /** Set by an edition whose guards decide access another way; only its compilers read it. */
  readonly edition?: unknown;
}

/** The kind a by-id read of one conversation addresses; an edition may address its own kinds (`edition`). */
export type SessionKindScope =
  | { readonly kind: 'chat' }
  | { readonly kind: 'agent' }
  | { readonly kind: 'edition'; readonly edition: unknown };

/** What an archive list reads as archived: the conversation-wide flag, or an edition's own state. */
export type ArchivedState =
  | { readonly kind: 'flag' }
  | { readonly kind: 'edition'; readonly edition: unknown };

/** A condition an edition adds to a write (a run that must still hold its lease); only its compilers read it. */
export interface SessionCondition {
  readonly edition: unknown;
}

/**
 * Named fields a write sets, removes, increments, adds to or takes from (an array of ids). Ids are strings; a store
 * types them as it stores them. The default edition's hooks return an empty patch.
 */
export interface SessionPatch {
  readonly set?: Readonly<Record<string, unknown>>;
  readonly unset?: readonly string[];
  readonly inc?: Readonly<Record<string, number>>;
  readonly addToSet?: Readonly<Record<string, string>>;
  readonly pull?: Readonly<Record<string, string>>;
}

/** The fields a read returns: these only, all but these, or every one it returns anyway and these hidden ones too. */
export type SessionFields =
  | { readonly include: readonly string[] }
  | { readonly exclude: readonly string[] }
  | { readonly alsoHidden: readonly string[] };

/**
 * One conversation a handler addresses after its guard granted it: by id, in the org (unless `orgId` is left out),
 * live (unless `live` is false), of a kind, of one agent and of one owner when named.
 */
export interface SessionRef {
  readonly id: string;
  readonly orgId?: string;
  readonly userId?: string;
  readonly kind?: SessionKindScope;
  readonly agentKey?: string;
  /** False addresses a deleted conversation too. */
  readonly live?: boolean;
  /** `false`: only while it is not archived; `notTrue`: only while its archive flag is not true. */
  readonly archived?: false | 'notTrue';
  /** A condition an edition adds (a run that must still hold its lease). */
  readonly condition?: SessionCondition;
}

/** A list's own conditions beside its access scope. */
export interface SessionListState {
  /** `no`: not archived; `notTrue`: the archive flag is not true; an `ArchivedState`: the archive's rows. */
  readonly archived?: 'no' | 'notTrue' | ArchivedState;
  /** Plain chats only (an owned list: agent chats are listed per agent). */
  readonly plainChatsOnly?: boolean;
  /** One conversation by id. */
  readonly id?: string;
  /** Without `id`: every conversation but the hidden branches of Compare models. */
  readonly listedOnly?: boolean;
  /** The rows' status. */
  readonly status?: string;
}

/** A list's query-string conditions (`?projectId=`, `?startDate=`/`?endDate=`, `?shared=`). */
export interface SessionListParams {
  readonly projectFilter?:
    { kind: 'unassigned' } | { kind: 'project'; id: string };
  readonly startDate?: Date;
  readonly endDate?: Date;
  readonly isSharedFilter?: boolean;
}

/** The caller's own agent chats of every agent but `excludeAgentKeys`: archive lists that have no agent to scope by. */
export interface OwnAgentChats {
  readonly kind: 'ownAgentChats';
  readonly orgId: string;
  readonly userId: string;
  readonly excludeAgentKeys: readonly string[] | null;
  /** The archive state an edition adds to such a list. */
  readonly ownArchived?: ArchivedState;
}

/** The sessions one list reads: an access scope narrowed by the list's state and query parameters. */
export interface SessionSelection {
  readonly scope: SessionReadScope | OwnAgentChats;
  readonly state?: SessionListState;
  readonly params?: SessionListParams;
}

/** A title search: the escaped pattern, and the sessions whose content matched. */
export interface SessionSearch {
  readonly escaped: string;
  readonly contentMatchIds?: readonly string[];
}

export const NO_PATCH: SessionPatch = {};

/** Every part of a patch, merged left to right (a later `set` of the same field wins). */
export function mergePatches(...patches: SessionPatch[]): SessionPatch {
  const out: {
    set: Record<string, unknown>;
    unset: string[];
    inc: Record<string, number>;
    addToSet: Record<string, string>;
    pull: Record<string, string>;
  } = { set: {}, unset: [], inc: {}, addToSet: {}, pull: {} };
  for (const p of patches) {
    Object.assign(out.set, p.set);
    out.unset.push(...(p.unset ?? []));
    for (const [k, n] of Object.entries(p.inc ?? {}))
      out.inc[k] = (out.inc[k] ?? 0) + n;
    Object.assign(out.addToSet, p.addToSet);
    Object.assign(out.pull, p.pull);
  }
  return {
    ...(Object.keys(out.set).length > 0 && { set: out.set }),
    ...(out.unset.length > 0 && { unset: [...new Set(out.unset)] }),
    ...(Object.keys(out.inc).length > 0 && { inc: out.inc }),
    ...(Object.keys(out.addToSet).length > 0 && { addToSet: out.addToSet }),
    ...(Object.keys(out.pull).length > 0 && { pull: out.pull }),
  };
}

export const isEmptyPatch = (p: SessionPatch): boolean =>
  Object.keys(mergePatches(p)).length === 0;

/** How one store compiles an edition's parts into its own query language (`Q`). */
export interface EditionCompilers<Q> {
  readScope(scope: SessionReadScope): Q;
  kind(edition: unknown): Q;
  archivedState(edition: unknown): Q;
  condition(edition: unknown): Q;
  /** The conditions an edition adds to a row write (`RowWhere.edition`). */
  rowCondition(edition: unknown): Q;
}

const compilers = new Map<string, EditionCompilers<unknown>>();

/** An edition registers how each store reads its parts; a store without one refuses them. */
export function registerEditionCompilers<Q>(
  store: 'mongo' | 'postgres',
  c: EditionCompilers<Q> | undefined,
): void {
  if (c) compilers.set(store, c);
  else compilers.delete(store);
}

export function editionCompilers<Q>(
  store: 'mongo' | 'postgres',
): EditionCompilers<Q> {
  const c = compilers.get(store);
  if (!c)
    throw new Error(
      `This edition's conversation access is not available on the ${store} document store`,
    );
  return c as EditionCompilers<Q>;
}
