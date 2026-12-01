/**
 * The answer-share writes of the conversation repository on PostgreSQL: a member's ask added to an answer, asks closed,
 * a share written, a share ended. Each reads the answer row locked (`FOR UPDATE`) in its unit of work, checks what must
 * still hold (the answer's version, the share it was read with and the people it keeps from it, the asks the same
 * person already made) and writes, so concurrent asks never refuse each other or the asker's own share, dismiss or
 * stop: the second waits for the first. Each gives the row a fresh change stamp, as the row writer does for every row it writes, taken before the row
 * is written.
 */
import type { Tx as PgKernelTx } from '../../../db';
import { assertOrg, inUnit, oidOf } from '../../pg-util';
import type { Tx } from '../../uow';
import { reserveRevs } from '../row-writer/pg';
import type {
  AnswerConsentChange,
  AnswerConsentDto,
  AnswerConsentEntryDto,
  AnswerRowRef,
  ClosedShareRequestState,
  EndedAnswerShare,
  NewAnswerShare,
  ShareRequestDto,
} from '../types';

type Json = Record<string, unknown>;

interface LockedAnswer {
  id: string;
  session_id: string;
  label_ver: string | null;
  consent: Json | null;
  consent_to: Json[];
  share_requests: Json[];
  label_history: Json[];
}

interface OpenAsks {
  ver: string;
  by?: readonly string[];
  notSince?: string | null;
}

const LOCK_ANSWER = `/* pipeshub:conversation.lock_answer */ SELECT m.id, m.session_id, m.label_ver, m.consent, m.consent_to,
  m.share_requests, m.label_history FROM conversation.chat_messages m
  WHERE m.org_id = $1 AND m.session_id = $2::text AND m.id = $3::text AND m.message_type IN ('bot_response', 'error')
    AND m.removed_at IS NULL FOR UPDATE`;

/** The same row unlocked, to see whether a write is needed before its chat's stamp is taken (stamp, then row: one order). */
const PEEK_ANSWER = `/* pipeshub:conversation.peek_answer */ SELECT m.id, m.session_id, m.label_ver, m.consent, m.consent_to,
  m.share_requests, m.label_history FROM conversation.chat_messages m
  WHERE m.org_id = $1 AND m.session_id = $2::text AND m.id = $3::text AND m.message_type IN ('bot_response', 'error')
    AND m.removed_at IS NULL`;

const WRITE_SHARES = `/* pipeshub:conversation.write_answer_shares */ UPDATE conversation.chat_messages m
  SET consent = $4::jsonb, consent_to = $5::jsonb, share_requests = $6::jsonb, label_history = $7::jsonb, change_rev = $8,
      updated_at = $9
  WHERE m.org_id = $1 AND m.session_id = $2::text AND m.id = $3::text`;

/** The next change stamp of the chat, before its row is written (the row writer's stamp: one per row write). */
const reserveChangeRev = (k: PgKernelTx, sessionId: string): Promise<number> =>
  reserveRevs(k, oidOf(sessionId) ?? '', 1);

/**
 * Whether the answer is one of the chat's in the org the unit runs as. The document store's writes match nothing for
 * an answer of another org and take its chat's stamp all the same; this store cannot see that chat, so it answers the
 * same nothing before it takes any stamp.
 */
const answerSeen = async (k: PgKernelTx, row: AnswerRowRef): Promise<boolean> =>
  (await lockAnswer(k, row, false)) !== null;

async function lockAnswer(
  k: PgKernelTx,
  row: AnswerRowRef,
  lock = true,
): Promise<LockedAnswer | null> {
  const session = oidOf(row.sessionId);
  const message = oidOf(row.messageId);
  if (!session || !message) return null;
  const { rows } = await k.query<LockedAnswer>(
    lock ? LOCK_ANSWER : PEEK_ANSWER,
    [k.orgId, session, message],
  );
  return rows[0] ?? null;
}

async function writeShares(
  k: PgKernelTx,
  locked: LockedAnswer,
  changeRev: number,
  next: ShareFields,
): Promise<void> {
  await k.query(WRITE_SHARES, [
    k.orgId,
    locked.session_id,
    locked.id,
    next.consent === null ? null : JSON.stringify(next.consent),
    JSON.stringify(next.consentTo),
    JSON.stringify(next.shareRequests),
    JSON.stringify(next.labelHistory),
    changeRev,
    new Date(),
  ]);
}

/** The answer at the version it was read at; a row from before labels has none. */
const atVersion = (
  locked: LockedAnswer,
  labelVer: string | undefined,
): boolean => (locked.label_ver ?? null) === (labelVer ?? null);

const timeOf = (v: unknown): number =>
  v instanceof Date ? v.getTime() : new Date(String(v)).getTime();

/** The share exactly as it was read: none, or the same asker, time, version and scope. */
const shareIs = (
  stored: Json | null,
  expected: AnswerConsentDto | null,
): boolean =>
  expected === null
    ? stored === null
    : stored !== null &&
      String(stored.by) === expected.by &&
      timeOf(stored.at) === expected.at.getTime() &&
      stored.ver === expected.ver &&
      stored.scope === expected.scope;

/** Each entry is still named in the stored share, with the same membership. */
const stillNamed = (
  stored: Json[],
  entries: readonly AnswerConsentEntryDto[],
): boolean =>
  entries.every((e) =>
    stored.some(
      (c) => String(c.userId) === e.userId && c.memberSince === e.memberSince,
    ),
  );

const isOpenAsk = (r: Json, asks: OpenAsks): boolean =>
  r.state === 'open' &&
  r.ver === asks.ver &&
  (!asks.by || asks.by.includes(String(r.by))) &&
  (asks.notSince === undefined ||
    (r.memberSince !== undefined && r.memberSince !== asks.notSince));

const consentDtoOf = (c: Json): AnswerConsentDto => ({
  by: String(c.by),
  at: new Date(String(c.at)),
  ver: String(c.ver),
  scope: c.scope as AnswerConsentDto['scope'],
  ...(c.how !== undefined && { how: c.how as AnswerConsentDto['how'] }),
  ...(c.agents !== undefined && { agents: [...(c.agents as string[])] }),
  ...(c.on !== undefined && {
    on: (c.on as Array<{ row: string; ver: string }>).map(({ row, ver }) => ({
      row,
      ver,
    })),
  }),
});

const entryDtoOf = (e: Json): AnswerConsentEntryDto => ({
  userId: String(e.userId),
  memberSince: String(e.memberSince),
});

/** A consent as the document schema keeps it: its own fields, in its order. */
const storedConsent = (c: AnswerConsentDto & { except?: string[] }): Json => ({
  by: c.by,
  at: c.at,
  ver: c.ver,
  scope: c.scope,
  ...(c.how !== undefined && { how: c.how }),
  ...(c.agents !== undefined && { agents: [...c.agents] }),
  ...(c.on !== undefined && {
    on: c.on.map(({ row, ver }) => ({ row, ver })),
  }),
  ...(c.except !== undefined && { except: [...c.except] }),
});

/** The share fields of a locked answer, to change and write back. */
interface ShareFields {
  consent: Json | null;
  consentTo: Json[];
  shareRequests: Json[];
  labelHistory: Json[];
}

const current = (locked: LockedAnswer): ShareFields => ({
  consent: locked.consent,
  consentTo: [...locked.consent_to],
  shareRequests: [...locked.share_requests],
  labelHistory: [...locked.label_history],
});

export function addShareRequest(
  row: AnswerRowRef,
  labelVer: string | undefined,
  request: ShareRequestDto,
  share: AnswerConsentDto | null,
  tx?: Tx,
): Promise<boolean> {
  return inUnit(tx, { write: true }, async (k) => {
    assertOrg(k, row.orgId);
    if (!(await answerSeen(k, row))) return false;
    const changeRev = await reserveChangeRev(k, row.sessionId);
    const locked = await lockAnswer(k, row);
    if (!locked || !atVersion(locked, labelVer)) return false;
    const theirs = (r: Json): boolean =>
      String(r.by) === request.by && r.ver === request.ver;
    // One waiting ask per person per version: no ask of theirs open, and either none at all, or the share the caller
    // found (none, or one that no longer covers them) unchanged since. A dismissed, answered or void ask leaves them
    // free to ask again.
    if (locked.share_requests.some((r) => theirs(r) && r.state === 'open'))
      return false;
    if (locked.share_requests.some(theirs) && !shareIs(locked.consent, share))
      return false;
    const next = current(locked);
    next.shareRequests.push({
      by: request.by,
      at: request.at,
      ver: request.ver,
      state: request.state,
      ...(request.memberSince !== undefined && {
        memberSince: request.memberSince,
      }),
    });
    await writeShares(k, locked, changeRev, next);
    return true;
  });
}

export function closeShareRequests(
  row: AnswerRowRef,
  asks: OpenAsks & { state: ClosedShareRequestState },
  tx?: Tx,
): Promise<string[]> {
  return inUnit(tx, { write: true }, async (k) => {
    assertOrg(k, row.orgId);
    if (!(await answerSeen(k, row))) return [];
    const changeRev = await reserveChangeRev(k, row.sessionId);
    const locked = await lockAnswer(k, row);
    if (!locked || !locked.share_requests.some((r) => isOpenAsk(r, asks)))
      return [];
    const closed: string[] = [];
    const next = current(locked);
    next.shareRequests = locked.share_requests.map((r) => {
      if (!isOpenAsk(r, asks)) return r;
      closed.push(String(r.by));
      return { ...r, state: asks.state };
    });
    await writeShares(k, locked, changeRev, next);
    return closed;
  });
}

export function setAnswerConsent(
  row: AnswerRowRef,
  share: NewAnswerShare,
  tx?: Tx,
): Promise<string[] | null> {
  const { consent, consentTo, labelVer, expected } = share;
  const covered: OpenAsks = {
    ver: consent.ver,
    ...(share.covers !== 'everyone' && { by: share.covers }),
  };
  // The people it names beside those it adds come from the share it read. A stop for one of them changes no field of
  // that share, so each must still be named: else this write would name again someone just stopped.
  const adds = share.covers === 'everyone' ? undefined : share.covers;
  const kept =
    consentTo && adds ? consentTo.filter((e) => !adds.includes(e.userId)) : [];
  return inUnit(tx, { write: true }, async (k) => {
    assertOrg(k, row.orgId);
    if (!(await answerSeen(k, row))) return null;
    const changeRev = await reserveChangeRev(k, row.sessionId);
    const locked = await lockAnswer(k, row);
    if (
      !locked ||
      !atVersion(locked, labelVer) ||
      !shareIs(locked.consent, expected) ||
      !stillNamed(locked.consent_to, kept)
    )
      return null;
    const answered: string[] = [];
    const next = current(locked);
    next.consent = storedConsent(consent);
    // A share with everyone covers everyone: whom an earlier share named goes.
    next.consentTo = consentTo
      ? consentTo.map((e) => ({ userId: e.userId, memberSince: e.memberSince }))
      : [];
    next.shareRequests = locked.share_requests.map((r) => {
      if (!isOpenAsk(r, covered)) return r;
      answered.push(String(r.by));
      return { ...r, state: 'shared' };
    });
    await writeShares(k, locked, changeRev, next);
    return answered;
  });
}

export function changeAnswerConsent(
  row: AnswerRowRef,
  change: AnswerConsentChange,
  tx?: Tx,
): Promise<boolean> {
  const { expected, people } = change;
  return inUnit(tx, { write: true }, async (k) => {
    assertOrg(k, row.orgId);
    if (!(await answerSeen(k, row))) return false;
    const changeRev = await reserveChangeRev(k, row.sessionId);
    const locked = await lockAnswer(k, row);
    if (
      !locked ||
      !atVersion(locked, change.labelVer) ||
      !shareIs(locked.consent, expected) ||
      locked.consent === null
    )
      return false;
    const next = current(locked);
    const except = ((locked.consent.except as string[] | undefined) ?? []).map(
      String,
    );
    if (!change.stop) {
      next.consent = {
        ...locked.consent,
        except: except.filter((id) => !people.includes(id)),
      };
    } else if (expected.scope === 'people') {
      next.consentTo = locked.consent_to.filter(
        (e) => !people.includes(String(e.userId)),
      );
    } else {
      next.consent = {
        ...locked.consent,
        except: [...except, ...people.filter((id) => !except.includes(id))],
      };
    }
    await writeShares(k, locked, changeRev, next);
    return true;
  });
}

export function clearAnswerConsent(
  row: AnswerRowRef,
  onlyBy: string | undefined,
  tx?: Tx,
): Promise<EndedAnswerShare | null> {
  return inUnit(tx, { write: true }, async (k) => {
    assertOrg(k, row.orgId);
    if (!(await answerSeen(k, row))) return null;
    const changeRev = await reserveChangeRev(k, row.sessionId);
    const locked = await lockAnswer(k, row);
    if (
      !locked?.consent ||
      (onlyBy !== undefined && String(locked.consent.by) !== onlyBy)
    )
      return null;
    const ended: EndedAnswerShare = {
      consent: consentDtoOf(locked.consent),
      consentTo: locked.consent_to.map(entryDtoOf),
    };
    const next = current(locked);
    next.consent = null;
    next.consentTo = [];
    await writeShares(k, locked, changeRev, next);
    return ended;
  });
}

export function clearArchivedConsents(
  row: AnswerRowRef,
  only: { by?: string; ver?: string } = {},
  tx?: Tx,
): Promise<AnswerConsentDto[]> {
  const matches = (entry: Json): boolean => {
    const c = entry.consent as Json | null | undefined;
    return (
      c !== null &&
      typeof c === 'object' &&
      (only.by === undefined || String(c.by) === only.by) &&
      (only.ver === undefined || entry.ver === only.ver)
    );
  };
  return inUnit(tx, { write: true }, async (k) => {
    assertOrg(k, row.orgId);
    const peek = await lockAnswer(k, row, false);
    // Nothing archived is shared, as on every answer never shared at an earlier version: no stamp is taken for nothing.
    if (!peek?.label_history.some(matches)) return [];
    const changeRev = await reserveChangeRev(k, row.sessionId);
    const locked = await lockAnswer(k, row);
    if (!locked) return [];
    const ended: AnswerConsentDto[] = [];
    const next = current(locked);
    next.labelHistory = locked.label_history.map((entry) => {
      if (!matches(entry)) return entry;
      ended.push(consentDtoOf(entry.consent as Json));
      const { consent: _c, consentTo: _t, ...rest } = entry;
      return rest;
    });
    await writeShares(k, locked, changeRev, next);
    return ended;
  });
}
