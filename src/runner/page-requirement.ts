import type { WorkflowGraph } from '@graph/types.ts'

function hasSelector(selector: string | { readonly value: string } | undefined): boolean {
  return (typeof selector === 'string' ? selector : selector?.value ?? '').trim() !== ''
}

export function workflowNeedsBrowser(graphs: readonly WorkflowGraph[]): boolean {
  return graphs.some(graph => graph.nodes.some(node => {
    if(node.config.type==='parallel-tasks' && workflowNeedsBrowser(node.config.tasks.flatMap(task=>task.graph?[task.graph]:[])))return true
    const type = node.config.type
    if (type === 'start' && node.config.url.trim() !== '') return true
    if (type === 'page-action') return node.config.steps.some(step => step.type !== 'wait' || hasSelector(step.selector))
    if (type === 'list-row-action') return true
    if (type === 'wait') return hasSelector(node.config.selector)
    if (type === 'file-download' || type === 'open-page' || type === 'click' || type === 'type' || type === 'extract' || type === 'api-listen') return true
    return type === 'condition' && (node.config.mode === 'url' || node.config.mode === 'element')
  }))
}

export function workflowHasNavigation(graphs: readonly WorkflowGraph[]): boolean {
  return graphs.some(graph => graph.nodes.some(node => {
    if(node.config.type==='parallel-tasks' && workflowHasNavigation(node.config.tasks.flatMap(task=>task.graph?[task.graph]:[])))return true
    if (node.config.type === 'start' || node.config.type === 'open-page') return node.config.url.trim() !== ''
    if (node.config.type === 'page-action') return node.config.steps.some(step => step.type === 'open' && step.url.trim() !== '')
    return false
  }))
}

export function workflowNeedsExistingPage(graphs: readonly WorkflowGraph[]): boolean {
  return workflowNeedsBrowser(graphs) && !workflowHasNavigation(graphs)
}

/** Window loops can supply their initial navigation inside the loop body. */
export function workflowNeedsStartUrl(graphs: readonly WorkflowGraph[]): boolean {
  if (!workflowNeedsBrowser(graphs) || graphs.some(graph => graph.nodes.some(node => node.config.type === 'start' && node.config.url.trim() !== ''))) return false
  const hasWindowLoop = graphs.some(graph => graph.nodes.some(node => node.config.type === 'for-each' && node.config.windowExecution))
  return !hasWindowLoop || !workflowHasNavigation(graphs)
}

export function usablePageUrl(url: string | undefined): boolean {
  const clean = url?.trim() ?? ''
  return clean !== '' && !/^about:blank(?:$|[?#])/i.test(clean)
}
