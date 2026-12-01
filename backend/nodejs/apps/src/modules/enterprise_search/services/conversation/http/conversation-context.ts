import { InternalServerError } from '../../../../../libs/errors/http.errors';
import { AuthenticatedUserRequest } from '../../../../../libs/middlewares/types';
import { AccessPath } from '../../../../authz/domain/types';
import type { ProjectDto } from '../../../../projects/types/project.interfaces';
import type {
  SessionKindScope,
  SessionReadScope,
} from '../../../../../libs/repositories/conversation';
import { AccessView, Caller, GrantedRole } from '../domain/types';
import { ScopedSession } from '../scoped-session';
import { LeaseHandle, LeaseLostError } from '../turn/run-lease';

export interface ConversationAccessGrant {
  readonly session: ScopedSession;
  readonly role: GrantedRole;
  readonly via: readonly AccessPath[];
  readonly caller: Caller;
  /** Set by guards whose policy describes the caller's access in responses. */
  readonly view?: AccessView;
}

export interface ConversationRequestContext {
  /** Per-conversation routes. */
  readonly grant?: ConversationAccessGrant;
  readonly caller: Caller;
  /** List routes: the sessions the caller may list, as each store compiles them. */
  readonly listScope?: SessionReadScope;
  /** List routes with `sharedWithMeList`: chats shared to the caller directly or through a team. */
  readonly sharedListScope?: SessionReadScope;
  /** List routes: projects whose shared chats the caller can see. */
  readonly accessibleProjectIds?: readonly string[];
  /**
   * Set by guards whose access policy adds turn preconditions and run leases: the turn handlers
   * then run those checks before the first stream byte. Absent with the default guards.
   */
  readonly extended?: boolean;
  /** The conversation's project, loaded by `runLease()` when the conversation has one. */
  readonly project?: ProjectDto;
  /**
   * Set by a guard that authorized a conversation of another kind than the route's own; the
   * handlers that read their conversation by kind then read that kind instead.
   */
  readonly kindScope?: SessionKindScope;
  /**
   * Set by a guard whose conversation's rows are read as another chat than the grant's session says (a thread's, read
   * as a part of its room: the room's owner and people, under the thread's own id).
   */
  readonly readSession?: ScopedSession;
  /**
   * Set by `runLease()` under an extended policy: acquired, not heartbeating. The turn handler takes it with
   * `claimLease(req)`, starts the heartbeat, and settles it through `TurnLifecycle`. A lease nobody
   * claims is released when the response closes.
   */
  readonly lease?: LeaseHandle;
}

type LeaseState = 'held' | 'claimed' | 'released';
const leaseStates = new WeakMap<LeaseHandle, LeaseState>();

const contexts = new WeakMap<object, ConversationRequestContext>();

/** Throws when no guard ran, so a route that forgot its guard fails closed. */
export function conversationContextOf(
  req: AuthenticatedUserRequest,
): ConversationRequestContext {
  const ctx = contexts.get(req);
  if (!ctx) {
    throw new InternalServerError('conversation guard not mounted');
  }
  return ctx;
}

/** The project the guard checked, as an AI request takes it (string ids); undefined when it checked none. */
export const guardedProjectOf = (
  req: AuthenticatedUserRequest,
): ProjectDto | undefined => {
  const { project } = conversationContextOf(req);
  return project;
};

/** Whether the guard applied an extended policy; false when no guard ran, which keeps a handler mounted without one on the default path. */
export function extendedTurnFor(req: object): boolean {
  return contexts.get(req)?.extended === true;
}

/** The kind a handler reads its conversation as: the guard's when it set one, else the handler's own. */
export function kindScopeOf(
  req: object,
  own: SessionKindScope,
): SessionKindScope {
  return contexts.get(req)?.kindScope ?? own;
}

export function setConversationContext(
  req: AuthenticatedUserRequest,
  ctx: ConversationRequestContext,
): void {
  contexts.set(req, ctx);
}

export function listScopeOf(req: AuthenticatedUserRequest): SessionReadScope {
  const { listScope } = conversationContextOf(req);
  if (!listScope) {
    throw new InternalServerError('list guard not mounted');
  }
  return listScope;
}

/** For per-conversation handlers; a list or `caller()` route has no grant and fails closed. */
export function conversationGrantOf(
  req: AuthenticatedUserRequest,
): ConversationAccessGrant {
  const { grant } = conversationContextOf(req);
  if (!grant) {
    throw new InternalServerError('conversation guard not mounted');
  }
  return grant;
}

export function sharedListScopeOf(
  req: AuthenticatedUserRequest,
): SessionReadScope {
  const { sharedListScope } = conversationContextOf(req);
  if (!sharedListScope) {
    throw new InternalServerError('shared list guard not mounted');
  }
  return sharedListScope;
}

/** The chat a guarded request's rows are read as, for the reader check; undefined when no guard granted one. */
export function readSessionOf(req: object): ScopedSession | undefined {
  const ctx = contexts.get(req);
  return ctx?.readSession ?? ctx?.grant?.session;
}

/** The grant's access view under an extended policy; undefined otherwise, so responses keep their default shape. */
export function accessViewOf(
  req: AuthenticatedUserRequest,
): AccessView | undefined {
  const ctx = conversationContextOf(req);
  return ctx.extended === true ? ctx.grant?.view : undefined;
}

/** Marks the lease as `held` until a handler claims it. */
export function trackLease(lease: LeaseHandle): void {
  leaseStates.set(lease, 'held');
}

/**
 * The turn handler takes ownership of the context's lease and becomes responsible for settling it.
 * Throws `LeaseLostError` when the response already closed and the lease was released unclaimed.
 */
export function claimLease(req: AuthenticatedUserRequest): LeaseHandle {
  const { lease } = conversationContextOf(req);
  if (!lease) {
    throw new InternalServerError('run lease not acquired');
  }
  if (leaseStates.get(lease) === 'released') {
    throw new LeaseLostError(lease.runId);
  }
  leaseStates.set(lease, 'claimed');
  return lease;
}

/** True when the lease was still unclaimed, which makes the caller responsible for releasing it. */
export function takeUnclaimedLease(lease: LeaseHandle): boolean {
  if (leaseStates.get(lease) !== 'held') {
    return false;
  }
  leaseStates.set(lease, 'released');
  return true;
}
