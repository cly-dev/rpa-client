import { describe, expect, it } from 'vitest'
import { createDefaultTemplate, createNode, parseWorkflow } from './index.ts'
import { containerSelectorPath } from './container-selector.ts'

describe('element locator mode compatibility', () => {
  it.each(['extract', 'wait'] as const)('defaults a new %s to container and preserves the preference after saving', type => {
    const node = createNode(type, { x: 0, y: 0 })
    expect(node.config).toHaveProperty('locatorMode', 'container')
    const graph = createDefaultTemplate()
    for (const mode of ['container', 'text'] as const) {
      const parsed = parseWorkflow({ ...graph, nodes: [...graph.nodes, { ...node, config: { ...node.config, locatorMode: mode } }] })
      expect(parsed.ok).toBe(true)
      if (parsed.ok) expect(parsed.graph.nodes.at(-1)!.config).toHaveProperty('locatorMode', mode)
    }
  })

  it.each(['extract', 'wait'] as const)('leaves legacy %s selectors unchanged and does not silently enable the new mode', type => {
    const node = createNode(type, { x: 0, y: 0 })
    const { locatorMode: _mode, ...config } = node.config as { locatorMode?: string; type: typeof type }
    const selector = 'text-exact:25.31USD · 父级:#old-order > div:nth-of-type(9)'
    const graph = createDefaultTemplate()
    const parsed = parseWorkflow({ ...graph, nodes: [...graph.nodes, { ...node, config: { ...config, selector } }] })
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.graph.nodes.at(-1)!.config).not.toHaveProperty('locatorMode')
      expect(parsed.graph.nodes.at(-1)!.config).toHaveProperty('selector', selector)
    }
  })

  it('recognizes only explicitly marked container selectors', () => {
    expect(containerSelectorPath('container:#form > .amount')).toBe('#form > .amount')
    expect(containerSelectorPath('text-exact:25.31USD')).toBeUndefined()
    expect(containerSelectorPath('#form > .amount')).toBeUndefined()
    expect(() => containerSelectorPath('container: ')).toThrow('容器选择器不能为空')
  })
})
