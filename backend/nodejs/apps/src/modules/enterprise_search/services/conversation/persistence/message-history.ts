import { getConversationRepository } from '../../../../../libs/repositories/conversation';
import type { Tx } from '../../../../../libs/repositories/uow';
import { IMessage } from '../../../types/conversation.interfaces';

export interface IConversationHistory {
  /**
   * Rows with `seq` below `seq`, oldest first: the history a turn is answered from. `withLabels` also reads each
   * row's `label`, which names records a reader may not see: for the history's label only, never for a response.
   */
  historyBefore(
    sessionId: { toString(): string } | string,
    seq: number,
<<<<<<< oss
    opts?: { dbSession?: ClientSession | null; withLabels?: boolean },
||||||| ee-base
    opts?: { dbSession?: ClientSession | null },
=======
    opts?: { tx?: Tx },
>>>>>>> ee-change
  ): Promise<IMessage[]>;
}

/** The history as the conversation repository stores it. */
export class ConversationHistory implements IConversationHistory {
  async historyBefore(
    sessionId: { toString(): string } | string,
    seq: number,
<<<<<<< oss
    opts: { dbSession?: ClientSession | null; withLabels?: boolean } = {},
||||||| ee-base
    opts: { dbSession?: ClientSession | null } = {},
=======
    opts: { tx?: Tx } = {},
>>>>>>> ee-change
  ): Promise<IMessage[]> {
<<<<<<< oss
    let query = ChatSessionMessage.find({
      sessionId,
      seq: { $lt: seq },
      ...NOT_REMOVED,
    }).sort({ seq: 1 });
    if (opts.withLabels) {
      query = query.select('+label') as typeof query;
    }
    if (opts.dbSession) {
      query = query.session(opts.dbSession);
    }
    return await query.lean().exec();
||||||| ee-base
    let query = ChatSessionMessage.find({
      sessionId,
      seq: { $lt: seq },
      ...NOT_REMOVED,
    }).sort({ seq: 1 });
    if (opts.dbSession) {
      query = query.session(opts.dbSession);
    }
    return await query.lean().exec();
=======
    return (await getConversationRepository().listLiveRowsBefore(
      String(sessionId),
      seq,
      opts.tx,
    )) as unknown as IMessage[];
>>>>>>> ee-change
  }
}
