import { ConversationAccessFields } from './domain/types';

/** Identity and state fields a guard stores on its grant. */
export interface ScopedSession extends ConversationAccessFields {
  readonly _id: { toString(): string };
  readonly initiator?: { toString(): string };
  readonly isArchived?: boolean;
  readonly agentKey?: string;
}
