import 'reflect-metadata'
import { expect } from 'chai'
import sinon from 'sinon'
import * as docStoreModule from '../../../../../../src/libs/repositories/doc-store'
import { setConversationRepository } from '../../../../../../src/libs/repositories/conversation'
import { setUserRepository } from '../../../../../../src/libs/repositories/user'
import * as shareNotification from '../../../../../../src/modules/enterprise_search/utils/share-notification'
import { useConversationExtensions } from '../../../../../../src/modules/enterprise_search/services/conversation/conversation-extensions'
import { ConversationSharing } from '../../../../../../src/modules/enterprise_search/services/conversation/sharing/conversation-sharing'

const ORG = 'a00000000000000000000000'
const OWNER = 'a00000000000000000000001'
const B = 'b00000000000000000000002'
const C = 'c00000000000000000000003'
const CHAT = 'f00000000000000000000004'

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * One chat in memory, with a row lock as PostgreSQL holds it: `findHarnessSession(..., { forUpdate: true }, tx)` waits
 * for any other unit that holds it, and the lock ends with the unit. The share's read waits a little after it reads, so
 * an unshare can commit in between.
 */
const world = () => {
  let sharedWith: Array<{ userId: string; accessLevel: string }> = [{ userId: B, accessLevel: 'read' }]
  let holder: object | undefined
  const waiters: Array<() => void> = []
  const release = (tx: object) => {
    if (holder !== tx) return
    holder = undefined
    waiters.shift()?.()
  }
  const row = () => ({ _id: CHAT, orgId: ORG, userId: OWNER, title: 'Chat', isShared: sharedWith.length > 0, sharedWith: sharedWith.map((s) => ({ ...s })) })
  const repo = {
    findHarnessSession: async (_id: string, _org: string, opts: { forUpdate?: boolean } = {}, tx?: object) => {
      if (opts.forUpdate === true && tx !== undefined) {
        while (holder !== undefined && holder !== tx) await new Promise<void>((resolve) => waiters.push(resolve))
        holder = tx
      }
      return { session: row(), sessionType: 'chat', nextSeq: 0 }
    },
    findSession: async (_ref: unknown, opts: { tx?: object } = {}) => {
      const read = row()
      if (opts.tx !== undefined && read.sharedWith.every((s) => s.userId !== C)) {
        // Only the share's read lingers: it is the one that adds C.
        if ((opts.tx as { slow?: boolean }).slow === true) await pause(30)
      }
      return read
    },
    // The sharing service writes the member ids as driver ids, so they are read back as text.
    updateSession: async (_ref: unknown, patch: { set: { sharedWith: Array<{ userId: unknown; accessLevel: string }> } }) => {
      sharedWith = patch.set.sharedWith.map((s) => ({ userId: String(s.userId), accessLevel: s.accessLevel }))
      return row()
    },
  }
  let units = 0
  sinon.stub(docStoreModule, 'createUnitOfWork').returns({
    run: async <T>(work: (tx: never) => Promise<T>): Promise<T> => {
      // The first unit is the share's.
      const tx = { slow: units++ === 0 }
      try {
        return await work(tx as never)
      } finally {
        release(tx)
      }
    },
  } as never)
  setConversationRepository(repo as never)
  setUserRepository({ listLiveByIds: async (_org: string, ids: string[]) => ids.map((_id) => ({ _id })) } as never)
  return { sharedWith: () => sharedWith.map((s) => s.userId), repo }
}

describe('sharing a chat while someone is unshared from it', () => {
  const grant = { session: { _id: CHAT } } as never
  const identity = { orgId: ORG, userId: OWNER, requestKey: {} } as never
  const env = process.env.DOC_STORE

  beforeEach(() => {
    sinon.stub(shareNotification, 'notifyChatShared').resolves()
    useConversationExtensions({
      content: { shared: async () => {}, revoke: async () => {}, unshared: async () => {} } as never,
    })
  })
  afterEach(() => {
    sinon.restore()
    useConversationExtensions(undefined)
    setConversationRepository(undefined)
    setUserRepository(undefined)
    if (env === undefined) delete process.env.DOC_STORE
    else process.env.DOC_STORE = env
  })

  it('on PostgreSQL, a share that read the list before an unshare committed never brings the person back', async () => {
    process.env.DOC_STORE = 'postgres'
    const w = world()
    const sharing = new ConversationSharing({} as never, true)
    const share = sharing.share(grant, identity, [C])
    await pause(5)
    const unshare = sharing.unshare(grant, identity, [B])
    await Promise.all([share, unshare])
    expect(w.sharedWith()).to.deep.equal([C])
  })

  it('on MongoDB, nothing more is read: the share runs as it did', async () => {
    delete process.env.DOC_STORE
    const w = world()
    const locked = sinon.spy(w.repo, 'findHarnessSession')
    await new ConversationSharing({} as never, true).share(grant, identity, [C])
    expect(locked.called).to.equal(false)
    expect(w.sharedWith()).to.deep.equal([B, C])
  })
})
