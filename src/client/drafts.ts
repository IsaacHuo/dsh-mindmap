import { mergeDocs } from '../shared/merge.ts'
import { validateDoc, type OutlineDoc } from '../shared/model.ts'
import { api } from './api.ts'

export interface Draft {
  key: string
  scope: string
  time: number
  base: OutlineDoc
  mine: OutlineDoc
}

let db: Promise<IDBDatabase> | undefined
function database(): Promise<IDBDatabase> {
  return db ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('dsh-mindmap-drafts', 1)
    req.onupgradeneeded = () => req.result.createObjectStore('drafts', { keyPath: 'key' }).createIndex('scope', 'scope')
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  }).catch(error => { db = undefined; throw error })
}

// Wait for commit, not just request success (quota can fail at commit).
async function transact<T>(op: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const conn = await database()
  return new Promise<T>((resolve, reject) => {
    const tx = conn.transaction('drafts', 'readwrite')
    tx.onabort = () => reject(tx.error)
    const req = op(tx.objectStore('drafts'))
    tx.oncomplete = () => resolve(req.result)
  })
}

export function removeDraft(d: Draft): Promise<void> {
  return transact(store => store.delete(d.key))
}

// Each editor owns its own snapshots. A late save cannot clear a newer edit.
export class DraftJournal {
  private scope: Promise<string>
  private current?: Draft
  private queue = Promise.resolve()
  constructor(id: string) {
    this.scope = api.info().then(info => JSON.stringify([info.docsDir, id]))
    void this.scope.catch(() => {})
  }
  async list(): Promise<Draft[]> {
    const scope = await this.scope
    const rows: Draft[] = await transact(store => store.index('scope').getAll(scope))
    return rows.sort((a, b) => b.time - a.time)
  }
  write(base: OutlineDoc, mine: OutlineDoc): Promise<void> {
    const task = this.queue.then(async () => {
      if (this.current?.mine === mine) return
      const scope = await this.scope
      const next = { key: scope + ':' + Date.now() + ':' + Math.random(), scope, time: Date.now(), base, mine }
      await transact(store => {
        const request = store.put(next)
        if (this.current) store.delete(this.current.key)
        return request
      })
      this.current = next
    })
    this.queue = task.catch(() => {})
    return task
  }
  clear(): void {
    this.queue = this.queue.then(async () => {
      if (this.current) await removeDraft(this.current)
      this.current = undefined
    }).catch(error => console.warn('[dsh-mindmap] draft cleanup', error))
  }
}

const equal = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

// The live merger prefers local changes. Recovery must preserve both versions
// when the two sides disagree, including structural changes it doesn't count.
export function recoverable(base: OutlineDoc, mine: OutlineDoc, latest: OutlineDoc): OutlineDoc | null {
  if (validateDoc(mine) !== null || !base || base.id !== latest.id || mine.id !== latest.id || base.revision > latest.revision ||
      base.rootId !== latest.rootId || base.rootId !== mine.rootId || validateDoc(base) !== null) return null
  for (const id of new Set([...Object.keys(base.nodes), ...Object.keys(mine.nodes), ...Object.keys(latest.nodes)])) {
    const a = base.nodes[id], b = mine.nodes[id], c = latest.nodes[id]
    if (equal(b, c) || equal(a, b) || equal(a, c)) continue
    if (!a || !b || !c || (!equal(a.children, b.children) && !equal(a.children, c.children) && !equal(b.children, c.children))) return null
  }
  const merged = mergeDocs(base, mine, latest)
  if (merged.conflicts || validateDoc(merged.doc) !== null) return null
  // Conflicting moves or a deletion of an edited subtree can change reachability.
  for (const [id, node] of Object.entries(merged.doc.nodes)) {
    const a = base.nodes[id], b = mine.nodes[id], c = latest.nodes[id]
    if (a && (!b || !c)) return null
    const expected = equal(a?.children, b?.children) ? c : b
    if (!equal(expected?.children, node.children)) return null
  }
  return merged.doc
}
