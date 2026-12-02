/**
 * The column lists and predicates the conversation statements share (`@{NAME}` markers), and `SQL` to fill them in.
 * Kept apart from `pg.ts` so the modules beside it (scoped reads, the row writer) use the same lists.
 */
import { fill } from '../pg-util';

export const SESSION_COLS = `s.id, s.session_type, s.user_id, s.initiator, s.title, s.is_shared, s.share_link, s.is_deleted, s.deleted_by,
  s.is_archived, s.archived_by, s.last_activity_at, s.status, s.fail_reason, s.next_seq, s.model_info, s.conversation_errors, s.metadata,
  s.agent_key, s.conversation_source, s.compacted_summary, s.compacted_at_turn_index, s.compacted_at_timestamp, s.project_id,
  s.project_visibility, s.version, s.nulls, s.is_pinned, s.rev, s.failed_run_by, s.project_visible_at, s.ext, s.created_at, s.updated_at`;
/** The chat's share rows (`conversation.share_rows`: a build that keeps its own share rows replaces that function). */
export const SHARED_WITH = `conversation.share_rows(s.org_id, s.id) AS shared_with`;

// The label columns (provenance, label_history) are left out on purpose: no statement that returns rows names them.
export const MESSAGE_COLS = `m.id, m.session_id, m.seq, m.message_type, m.content, m.content_format, m.status, m.confidence,
  m.citations, m.follow_up_questions, m.feedback, m.metadata, m.model_info, m.applied_filters, m.attachments, m.reference_data,
  m.tools, m.reasoning, m.parts, m.label_ver, m.consent, m.change_rev, m.removed_at, m.removed_by, m.author_user_id,
  m.requested_by, m.in_reply_to, m.answer_match_type, m.unavailable_tools, m.ext, m.created_at, m.updated_at, m.sender_id, m.harness`;

export const CITATION_COLS = `c.id, c.content, c.chunk_index, c.citation_type, c.metadata, c.version, c.created_at, c.updated_at`;

/**
 * The user is `$5` wherever these are used. Membership is read through `conversation.session_members`, which a build that
 * keeps share rows of its own replaces.
 */
export const IS_WRITER = `EXISTS (SELECT 1 FROM conversation.session_members w
  WHERE w.org_id = $1 AND w.session_id = s.id AND w.user_id = $5::text AND w.access_level = 'write')`;
export const IS_MEMBER = `EXISTS (SELECT 1 FROM conversation.session_members w
  WHERE w.org_id = $1 AND w.session_id = s.id AND w.user_id = $5::text)`;
/** The owner. A member a chat is shared with can read it but not continue, cancel or regenerate it. */
export const OWNER = `s.user_id = $5::text`;
/**
 * Who may delete or archive a chat: only its owner, and only when the owner started it or is also a member with write
 * access. A member who is not the owner never qualifies.
 */
export const INITIATOR_OR_WRITER = `(s.user_id = $5::text AND (s.initiator = $5::text OR ${IS_WRITER}))`;
/** An agent chat for the owner, or for a member it is shared with (at write level when asked); an archived chat is not shared on. */
export const AGENT_READ = `(s.user_id = $5::text OR (s.is_shared AND NOT s.is_archived AND ${IS_MEMBER}))`;
export const AGENT_WRITE = `(s.user_id = $5::text OR (s.is_shared AND NOT s.is_archived AND ${IS_WRITER}))`;

export const MACROS = {
  S: `${SESSION_COLS}, ${SHARED_WITH}`,
  SC: SESSION_COLS,
  M: MESSAGE_COLS,
  C: CITATION_COLS,
  OW: OWNER,
  W: IS_WRITER,
  MEM: IS_MEMBER,
};
export const SQL = (text: string, extra: Record<string, string> = {}): string =>
  fill(text, { ...extra, ...MACROS });

export const SORT_COLUMNS: Record<string, string> = {
  isPinned: 'is_pinned',
  lastActivityAt: 'last_activity_at',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
  title: 'title',
  _id: 'id',
};

/**
 * Ties follow the first sort key's direction (descending when there is none): equal timestamps keep creation order.
 * Only the keys the order uses count, so a key it leaves out cannot turn the ties around.
 */
const tieDirection = (used: ReadonlyArray<[string, 1 | -1]>): 'ASC' | 'DESC' =>
  used[0]?.[1] === 1 ? 'ASC' : 'DESC';

/** The document store's order: missing values first when ascending, last when descending; the id breaks ties. */
export function orderBy(sort: Record<string, 1 | -1>, alias: string): string {
  // only the map's own keys: a name such as `constructor` is not a column
  const used = Object.entries(sort).filter(([key]) =>
    Object.hasOwn(SORT_COLUMNS, key),
  );
  const parts = used.map(
    ([key, dir]) =>
      `${alias}${SORT_COLUMNS[key]} ${dir === 1 ? 'ASC NULLS FIRST' : 'DESC NULLS LAST'}`,
  );
  if (!('_id' in sort)) parts.push(`${alias}id ${tieDirection(used)}`);
  return parts.join(', ');
}
