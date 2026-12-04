import type { NodeChange } from '@xyflow/react'

export interface NodeSelection {
  ids: string[]
  focusedId?: string
}

export function selectOnlyNode(id?: string): NodeSelection {
  return { ids: id === undefined ? [] : [id], focusedId: id }
}

export function updateNodeSelection(current: NodeSelection, changes: NodeChange[]): NodeSelection {
  const ids = new Set(current.ids)
  let focusedId = current.focusedId
  for (const change of changes) {
    if (change.type === 'select') {
      if (change.selected) {
        ids.add(change.id)
        focusedId = change.id
      } else ids.delete(change.id)
    } else if (change.type === 'remove') ids.delete(change.id)
  }
  if (focusedId === undefined || !ids.has(focusedId)) focusedId = [...ids].at(-1)
  return { ids: [...ids], focusedId }
}
