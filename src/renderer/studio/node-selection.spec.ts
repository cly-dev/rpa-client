import { describe, expect, it } from 'vitest'
import { selectOnlyNode, updateNodeSelection } from './node-selection.ts'

describe('canvas node selection', () => {
  it('replaces the previous selection when adding, copying or inserting a node', () => {
    let selection = updateNodeSelection(selectOnlyNode('old'), [
      { type: 'select', id: 'other', selected: true },
    ])
    expect(selection.ids).toEqual(['old', 'other'])
    selection = selectOnlyNode('new')
    // React Flow moves every selected node together when starting a drag.
    expect(selection).toEqual({ ids: ['new'], focusedId: 'new' })
    selection = updateNodeSelection(selection, [{ type: 'select', id: 'new', selected: true }])
    expect(selection.ids).toEqual(['new'])
  })

  it('preserves deliberate multiselection and focuses a remaining node on deselection', () => {
    const selection = updateNodeSelection(selectOnlyNode('first'), [
      { type: 'select', id: 'second', selected: true },
    ])
    expect(selection).toEqual({ ids: ['first', 'second'], focusedId: 'second' })
    expect(updateNodeSelection(selection, [
      { type: 'select', id: 'second', selected: false },
    ])).toEqual({ ids: ['first'], focusedId: 'first' })
  })

  it('handles batched selection events independently of their order and clears removed nodes', () => {
    const selection = updateNodeSelection(selectOnlyNode('old'), [
      { type: 'select', id: 'new', selected: true },
      { type: 'select', id: 'old', selected: false },
    ])
    expect(selection).toEqual({ ids: ['new'], focusedId: 'new' })
    expect(updateNodeSelection(selection, [{ type: 'remove', id: 'new' }])).toEqual(selectOnlyNode())
    expect(selectOnlyNode()).toEqual({ ids: [], focusedId: undefined })
  })
})
