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
    opts?: { tx?: Tx; withLabels?: boolean },
  ): Promise<IMessage[]>;
}

/** The history as the conversation repository stores it. */
export class ConversationHistory implements IConversationHistory {
  async historyBefore(
    sessionId: { toString(): string } | string,
    seq: number,
    opts: { tx?: Tx; withLabels?: boolean } = {},
  ): Promise<IMessage[]> {
    return (await getConversationRepository().listLiveRowsBefore(
      String(sessionId),
      seq,
      opts.tx,
      { withLabels: opts.withLabels },
    )) as unknown as IMessage[];
  }
}
