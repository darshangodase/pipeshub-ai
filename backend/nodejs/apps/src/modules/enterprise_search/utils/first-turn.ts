<<<<<<< oss
import mongoose, { Types } from 'mongoose';
import {
  scheduledTurnOf,
  scheduledTurnOrigin,
} from '../../agent-harness/transport/scheduled-turn-mark';
||||||| ee-base
import mongoose, { Types } from 'mongoose';
=======
import type { NewSession } from '../../../libs/repositories/conversation';
import { toDriverId } from '../../../libs/repositories/mongo';
>>>>>>> ee-change
import { CONVERSATION_STATUS } from '../constants/constants';
import { conversationExtensions } from '../services/conversation/conversation-extensions';
import {
  AppendedTurn,
  FirstTurnInput,
} from '../services/conversation/turn/turn-extension';
import { FollowUpBody } from './follow-up-turn';
import { openConversation } from './non-streaming-chat';
import { conversationTitleFromQuery } from './quoted-selection';
import { buildUserQueryMessage, extractModelInfo } from './utils';

export type { FirstTurnInput } from '../services/conversation/turn/turn-extension';

/**
 * A schedule's classic turn (ADR-SCH-02 D3): its conversation takes the id derived from the firing, so a second start
 * of the firing meets the one the first made, is named after the schedule and records which schedule made it.
 */
const scheduledSessionFields = (
  input: FirstTurnInput,
): Partial<IChatSession> & { _id?: Types.ObjectId } => {
  const mark = scheduledTurnOf(input.req);
  if (mark === null) return {};
  return {
    _id: new Types.ObjectId(mark.conversationId),
    title: mark.title,
    metadata: new Map(Object.entries({ origin: scheduledTurnOrigin(mark) })),
  };
};

const sessionFields = (
  input: FirstTurnInput,
<<<<<<< oss
  authorUserId: Types.ObjectId,
  orgId: Types.ObjectId,
): Partial<IChatSession> & { _id?: Types.ObjectId } => {
||||||| ee-base
  authorUserId: Types.ObjectId,
  orgId: Types.ObjectId,
): Partial<IChatSession> => {
=======
  authorUserId: string,
  orgId: string,
): NewSession => {
>>>>>>> ee-change
  const { target, link } = input;
  const body = input.body as FollowUpBody;
  return {
    orgId,
    userId: authorUserId,
    initiator: authorUserId,
    title: conversationTitleFromQuery(body.query),
    lastActivityAt: Date.now(),
    status: CONVERSATION_STATUS.INPROGRESS,
    modelInfo: extractModelInfo(body),
    ...(target.kind === 'agent'
      ? {
          agentKey: target.agentKey,
          sessionType: 'agent',
          // The unified chatSessions schema cannot default this: it also backs plain chats.
          conversationSource: 'agent_chat',
        }
      : { sessionType: 'chat' }),
    ...scheduledSessionFields(input),
    ...(link.projectId
      ? {
          projectId: link.projectId,
          projectVisibility: link.projectVisibility,
        }
      : {}),
  };
};

/** Creates the conversation and the caller's first `user_query` together. */
export async function createPlainFirstTurn(
  input: FirstTurnInput,
): Promise<AppendedTurn> {
  const body = input.body as FollowUpBody;
  const authorUserId = String(input.userId);
  const orgId = String(input.orgId);
  const userMessage = buildUserQueryMessage(
    body.query,
    body.appliedFilters,
    body.chatMode,
    input.attachments,
<<<<<<< oss
    input.command,
    { authorUserId },
||||||| ee-base
    { authorUserId },
=======
    { authorUserId: toDriverId(authorUserId) },
>>>>>>> ee-change
  );
  const { conversation, userRow } = await openConversation(
    sessionFields(input, authorUserId, orgId),
    userMessage,
  );
  return {
    conversation,
    userRow,
    run: { requestedBy: authorUserId, inReplyTo: userRow._id },
  };
}

/** Creates the conversation with the caller's first message, through the turn extension. */
export const createFirstTurn = (input: FirstTurnInput): Promise<AppendedTurn> =>
  conversationExtensions().turns.createFirstTurn(input);
