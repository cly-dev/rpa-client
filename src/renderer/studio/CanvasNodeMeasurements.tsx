import { useEffect } from 'react'
import { useStoreApi, useUpdateNodeInternals } from '@xyflow/react'

export function CanvasNodeMeasurements(): null {
  const store = useStoreApi()
  const updateNodeInternals = useUpdateNodeInternals()

  useEffect(() => {
    let active = true
    let queued = false
    const measureMissingNodes = (): void => {
      if (queued) return
      queued = true
      queueMicrotask(() => {
        queued = false
        if (!active) return
        const { domNode, nodeLookup } = store.getState()
        if (!domNode) return

        // Replacing controlled nodes can clear their handle bounds even when
        // the DOM boxes have not resized. Those handles are required for edges.
        const missing = [...nodeLookup.values()]
          .filter(node => !node.hidden && (!node.measured.width || !node.measured.height || !node.internals.handleBounds))
          .map(node => node.id)
        if (missing.length > 0) updateNodeInternals(missing)
      })
    }

    const unsubscribe = store.subscribe((state, previous) => {
      if (state.nodes !== previous.nodes || state.domNode !== previous.domNode) measureMissingNodes()
    })
    measureMissingNodes()
    return () => {
      active = false
      unsubscribe()
    }
  }, [store, updateNodeInternals])

  return null
}
