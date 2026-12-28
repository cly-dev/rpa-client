import { aiElementExtractFieldsError, isAiElementExtractMode } from './element-extraction.ts'
import { upstreamNodes } from './upstream-nodes.ts'
import { parallelConfigErrors } from './parallel-tasks.ts'
import { nodeOutputDefinitions } from './workflow-variables.ts'
import { NODE_CATALOG } from './catalog.ts'
import { approvalOutputName, validApprovalOutputName } from './approval-outputs.ts'
import type { NodeNotificationTrigger, ValidationIssue, ValueBinding, WorkflowGraph, WorkflowNode } from './types.ts'
import { switchCaseType, switchCaseValue } from './switch-cases.ts'
import { subflowInputTypeWarning } from './subflow-input-types.ts'
import { jsonRequestBodyTemplateError } from './json-request-template.ts'
import { notificationContentError, validDingTalkRobotUrl, webhookBodyTemplateError } from './webhook-body-template.ts'
import { DEFAULT_IMAGE_RECOGNITION_MAX_IMAGES, MAX_IMAGE_RECOGNITION_MAX_IMAGES } from './image-recognition-limits.ts'
import { webhookDestinations, selectedWebhookDestinations } from './webhook-destinations.ts'
import { windowLoopBody, windowLoopConfigError } from './window-loop.ts'
import { expandSubflows } from './expand-subflows.ts'

const MESSAGES: Record<ValidationIssue['code'], string> = {
  'empty-name': '节点名称不能为空',
  'entry-count': '一张图必须恰好有一个开始节点',
  'terminal-count': '一张图至少要有一个结束节点',
  'entry-mismatch': '入口必须指向开始节点',
  'dangling-edge': '连线引用了不存在的节点',
  'unknown-port': '连线使用了该节点没有的出口',
  'occupied-output': '同一个节点出口只能连接一个入口',
  'missing-outgoing': '非结束节点需要至少一条出边',
  'missing-incoming': '非开始节点需要至少一条入边',
  'unconnected-output': '节点出口没有连接后续节点',
  'unreachable-node': '节点无法从开始节点到达',
  'invalid-target': '连线指向了不接受入线的节点',
  'agent-prompt-empty': 'Agent 需要系统提示、任务内容，以及名称不重复且填写完整的结构化输出字段',
  'condition-ai-prompt-empty': 'AI 条件节点需要填写判断提示词',
  'unknown-binding': '变量绑定引用了不存在的节点或端口',
  'duplicate-id': '节点或连线 id 重复',
  'unknown-subflow': '请选择一个已发布的子流程和固定版本',
  'switch-empty-case': '多路判断至少需要一个分支值',
  'switch-invalid-case': '多路判断的数字或布尔匹配值无效',
  'switch-duplicate-case': '多路判断存在重复的精确匹配值，后续重复分支无法命中',
  'switch-ai-reason-output-invalid': 'AI 多路判断的判断依据变量名只能使用英文字母、数字和下划线，且不能以数字开头',
  'ai-element-extract-invalid': '请填写 AI 元素提取的输出字段',
  'image-recognition-invalid': '图片识别需要图片来源、1～8 张的识别上限、结果变量名，以及至少一个填写完整且不重复的分支；启用图片对比后还需要上传参考图或选择参考图变量',
  'list-row-action-invalid': '列表行操作需要数组数据源、行选择器、至少一个完整匹配字段和结果名称；删除未匹配行时还需要行内删除按钮选择器及大于 0 的最大删除数量',
  'missing-entry-workflow': '入口流程不存在',
  'subflow-cycle': '子流程调用存在循环',
  'declared-variable-empty': '声明流程变量时必须填写变量名',
  'wait-selector-empty': '等待元素出现或消失时必须配置元素选择器',
  'api-request-url-invalid': '接口请求需要有效的 HTTP(S) 请求 URL',
  'api-request-timeout-invalid': '接口请求超时必须大于 0 毫秒',
  'api-request-parameter-empty': '接口请求的查询参数或请求头缺少名称',
  'file-download-config-invalid': '请配置下载按钮、有效超时、文件大小上限（1～1024MB）和产出变量名',
  'api-request-body-invalid': '接口请求体不是有效的 JSON 模板',
  'subflow-required-input': '子流程必填输入需要配置传入值',
  'subflow-input-type-mismatch': '子流程输入映射的传入值类型不兼容',
  'webhook-url-invalid': 'Webhook 地址必须是有效的 HTTP(S) URL',
  'webhook-url-missing': '已启用通知，请先在流程 Webhook 设置中填写地址',
  'webhook-body-invalid': 'Webhook 消息体模板无效',
  'deferred-approval-branch-invalid': '循环内异步审批分支需要独立续跑，不能依赖审批前的浏览器页面，也不能再次进入审批节点',
  'window-loop-invalid': '多窗口循环配置无效',
}

function validApiUrl(url: string): boolean {
  const trimmed = url.trim()
  if (trimmed === '') return false
  // 动态 URL 在运行时才能解析；静态 URL 可提前校验协议和格式。
  if (/^\{\{[^{}]+\}\}/.test(trimmed)) return true
  const candidate = trimmed.replace(/\{\{[^{}]+\}\}/g, 'value')
  if (candidate.includes('{{') || candidate.includes('}}')) return false
  try {
    const parsed = new URL(candidate)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch { return false }
}

function issue(
  code: ValidationIssue['code'],
  extra: Pick<ValidationIssue, 'nodeId' | 'edgeId'> = {},
): ValidationIssue {
  return { code, message: MESSAGES[code], ...extra }
}

function bindingsOf(graph: WorkflowGraph, nodeId: string): ValueBinding[] {
  const node = graph.nodes.find(item => item.id === nodeId)
  if (node === undefined) return []
  const fromInputs = Object.values(node.inputBindings ?? {})
  if (node.config.type === 'type') return [...fromInputs, node.config.text]
  if (node.config.type === 'agent') return []
  if (node.config.type === 'api-request' && node.config.bodyType === 'multipart') return [...fromInputs, ...(node.config.formFields ?? []).map(field => field.value)]
  if (node.config.type === 'api-request' && node.config.bodyType === 'binary') return [...fromInputs, ...(node.config.file === undefined ? [] : [node.config.file])]
  if (node.config.type === 'condition') return [...fromInputs, node.config.left]
  if (node.config.type === 'image-recognition') return [...fromInputs, node.config.image]
  if (node.config.type === 'list-row-action') return [...fromInputs, node.config.source]
  if (node.config.type === 'parallel-tasks') return [...fromInputs, ...node.config.tasks.flatMap(task => task.inputMappings.map(item => item.source))]
  if (node.config.type === 'call-subflow') return [...fromInputs, ...(node.config.inputMappings ?? []).map(mapping => mapping.source)]
  if (node.config.type === 'approval') return [...fromInputs, ...node.config.fields.map(field => field.value), ...(node.config.content ? [node.config.content] : [])]
  return fromInputs
}

function bindingOk(graph: WorkflowGraph, binding: ValueBinding): boolean {
  if (binding.kind !== 'node-output') return true
  const source = graph.nodes.find(node => node.id === binding.nodeId)
  if (source === undefined) return false
  return dataOutputNames(source).includes(binding.port)
}

function dataOutputNames(node: WorkflowGraph['nodes'][number]): string[] {
  return nodeOutputDefinitions(node).filter(item => !item.overwrite).flatMap(item => [item.name, ...(item.aliases ?? [])])
}

/**
 * Structural checks the editor and file loader share.
 * @param graph - candidate workflow graph.
 * @returns issues in stable order; empty when the graph may be saved.
 */
export function validateGraph(graph: WorkflowGraph, subflows: readonly WorkflowGraph[] = [], externalNodes: readonly WorkflowNode[] = [], depth = 0): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  if(depth>10)return [{code:'subflow-cycle',message:'任务节点嵌套超过 10 层'}]
  for (const node of graph.nodes) if (node.config.type === 'for-each') {
    const message = windowLoopConfigError(node.config)
    if (message) issues.push({ ...issue('window-loop-invalid', { nodeId: node.id }), message })
  }
  for(const owner of graph.nodes)if(owner.config.type==='parallel-tasks')for(const task of owner.config.tasks)if(task.graph){
    const visible=[...externalNodes,...upstreamNodes(graph,owner.id)]
    const child={...task.graph,context:graph.context,webhook:graph.webhook}
    const nested=[...validateGraph(child,subflows,visible,depth+1),...validatePublishConnections(child,subflows)]
    for(const problem of nested)issues.push({...problem,nodeId:owner.id,message:`任务「${task.name}」：${problem.message}`})
  }
  for (const node of graph.nodes) if (node.config.type === 'parallel-tasks') for (const message of parallelConfigErrors(node.config, graph, subflows)) issues.push({ ...issue('unknown-subflow', { nodeId: node.id }), message })
  for (const node of graph.nodes) if (node.config.type === 'approval' && !validApprovalOutputName(approvalOutputName(node.config))) issues.push({ ...issue('declared-variable-empty', { nodeId: node.id }), message: '审核结果变量名无效：请使用英文字母、数字和下划线，且不能以数字开头或使用保留名称' })
  const destinations = webhookDestinations(graph.webhook)
  const destinationIds = new Set(destinations.map(item => item.id))
  const hasNotifications = graph.webhook?.onFinished === true || graph.nodes.some(node => node.type === 'handoff' || node.notifications?.enabled !== false && (node.notifications?.onSuccess || node.notifications?.onFailure || node.notifications?.onApprovalPending || node.notifications?.onApprovalApproved || node.notifications?.onApprovalRejected || node.notifications?.onApprovalTimeout))
  if (hasNotifications && destinations.length === 0) issues.push(issue('webhook-url-missing'))
  if (destinations.some(item => !item.id.trim() || !item.name.trim()) || destinationIds.size !== destinations.length) issues.push({ ...issue('webhook-url-invalid'), message: 'Webhook 名称和标识不能为空且不能重复' })
  for (const destination of destinations) {
    const webhookUrl = destination.url.trim()
    if (!webhookUrl) { issues.push({ ...issue('webhook-url-invalid'), message: `Webhook「${destination.name || '未命名'}」需要填写地址` }); continue }
    try {
      const parsed = new URL(webhookUrl)
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) issues.push(issue('webhook-url-invalid'))
    } catch { issues.push(issue('webhook-url-invalid')) }
    if (graph.webhook?.provider === 'dingtalk' && !validDingTalkRobotUrl(webhookUrl)) issues.push({ ...issue('webhook-url-invalid'), message: `Webhook「${destination.name}」应为钉钉机器人地址` })
  }
  if (graph.webhook?.onFinished && selectedWebhookDestinations(graph.webhook, graph.webhook.onFinishedDestinationIds).length === 0) issues.push({ ...issue('webhook-url-missing'), message: '流程结束通知至少选择一个 Webhook' })
  const webhookBodyError = graph.webhook?.provider === 'dingtalk'
    ? notificationContentError(graph.webhook.messageTemplate ?? '')
    : webhookBodyTemplateError(graph.webhook?.bodyTemplate ?? '', graph.webhook?.provider)
  if (webhookBodyError !== undefined) issues.push({ ...issue('webhook-body-invalid'), message: webhookBodyError })
  const starts = graph.nodes.filter(node => node.type === 'start')
  const ends = graph.nodes.filter(node => node.type === 'end')
  const nodeIds = new Set<string>()
  const edgeIds = new Set<string>()
  const notificationTriggers: readonly NodeNotificationTrigger[] = ['onSuccess', 'onFailure', 'onApprovalPending', 'onApprovalApproved', 'onApprovalRejected', 'onApprovalTimeout']

  for (const node of graph.nodes) {
    for (const trigger of notificationTriggers) {
      if (node.notifications?.enabled === false || node.notifications?.[trigger] !== true) continue
      const selected = node.notifications.destinationIds?.[trigger]
      if (selected !== undefined && (selected.length === 0 || selected.some(id => !destinationIds.has(id)))) issues.push({ ...issue('webhook-url-invalid', { nodeId: node.id }), message: '通知目标无效，请重新选择 Webhook' })
    }
    const notificationTemplates = node.type === 'handoff'
      ? [node.notifications?.messageTemplate || node.notifications?.messageTemplates?.onSuccess || (node.config.type === 'handoff' ? node.config.note : '')]
      : node.notifications === undefined ? [] : notificationTriggers
      .filter(trigger => node.notifications?.[trigger] === true)
      .map(trigger => node.notifications?.messageTemplates?.[trigger] ?? node.notifications?.messageTemplate ?? '')
    const notificationError = node.type !== 'handoff' && node.notifications?.enabled === false ? undefined : notificationTemplates.map(notificationContentError).find(error => error !== undefined)
    if (notificationError !== undefined) issues.push({ ...issue('webhook-body-invalid', { nodeId: node.id }), message: notificationError })
    if (nodeIds.has(node.id)) issues.push(issue('duplicate-id', { nodeId: node.id }))
    nodeIds.add(node.id)
    if (node.name.trim() === '') issues.push(issue('empty-name', { nodeId: node.id }))
    if (node.config.type === 'agent') {
      const outputs = node.config.outputs ?? []
      const outputNames = outputs.map(item => item.name.trim())
      if ((node.config.systemPrompt ?? '').trim() === '' || (node.config.task ?? '').trim() === '' || outputs.length === 0
        || outputs.some(item => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(item.name.trim()) || item.description.trim() === '') || new Set(outputNames).size !== outputNames.length) {
        issues.push(issue('agent-prompt-empty', { nodeId: node.id }))
      }
    }
    const config = node.config
    if (config.type === 'extract' && isAiElementExtractMode(config.mode)) {
      const message = aiElementExtractFieldsError(config.ai?.fields ?? [])
      if (message) issues.push({ ...issue('ai-element-extract-invalid', { nodeId: node.id }), message })
    }
    const saves = config.type === 'agent' || config.type === 'code' ? config.outputs?.length ? config.outputs : [config]
      : config.type === 'page-action' ? config.steps.filter(step => step.type === 'extract') : [config]
    if (saves.some(item => 'outputMode' in item && item.outputMode === 'update' && (!('updateVariable' in item) || !item.updateVariable?.trim()))) {
      issues.push({ ...issue('declared-variable-empty', { nodeId: node.id }), message: '覆盖已有变量时，请选择要覆盖的变量' })
    }
    if (node.config.type === 'condition' && node.config.mode === 'ai' && (node.config.aiPrompt ?? '').trim() === '') {
      issues.push(issue('condition-ai-prompt-empty', { nodeId: node.id }))
    }
    if (node.config.type === 'switch' && node.config.mode !== 'ai') {
      const config = node.config
      if (config.cases.length === 0) issues.push(issue('switch-empty-case', { nodeId: node.id }))
      const values = config.cases.map((_, index) => switchCaseValue(config, index))
      if (values.some(value => value === undefined)) issues.push(issue('switch-invalid-case', { nodeId: node.id }))
      const keys = values.map((value, index) => JSON.stringify([switchCaseType(config, index), value]))
      if (new Set(keys).size !== keys.length) issues.push(issue('switch-duplicate-case', { nodeId: node.id }))
    }
    if (node.config.type === 'switch' && node.config.mode === 'ai' && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(node.config.reasonOutputName?.trim() || 'reason')) {
      issues.push(issue('switch-ai-reason-output-invalid', { nodeId: node.id }))
    }
    if (node.config.type === 'image-recognition') {
      const config = node.config
      const ids = config.cases.map(item => item.id)
      const comparisonMissing = config.comparisonEnabled === true && (config.comparisonSourceMode === 'variable'
        ? config.comparisonImageSource === undefined || (config.comparisonImageSource.kind === 'literal' && (config.comparisonImageSource.value === null || (typeof config.comparisonImageSource.value === 'string' && config.comparisonImageSource.value.trim() === '')))
        : (config.comparisonImages?.filter(item => item.dataUrl.trim()).length ?? 0) === 0 && !config.comparisonImage?.trim())
      const maxImages = config.maxImages ?? DEFAULT_IMAGE_RECOGNITION_MAX_IMAGES
      const maxImagesInvalid = !Number.isInteger(maxImages) || maxImages < 1 || maxImages > MAX_IMAGE_RECOGNITION_MAX_IMAGES
      if (config.outputName.trim() === '' || config.cases.length === 0 || config.cases.some(item => !item.id.trim() || !item.name.trim() || !item.prompt.trim()) || new Set(ids).size !== ids.length || (config.image.kind === 'literal' && typeof config.image.value === 'string' && config.image.value.trim() === '') || comparisonMissing || maxImagesInvalid) {
        issues.push(issue('image-recognition-invalid', { nodeId: node.id }))
      }
    }
    if (node.config.type === 'call-subflow' && (node.config.workflowId.trim() === '' || node.config.workflowVersion === undefined || node.config.workflowVersion < 1)) {
      issues.push(issue('unknown-subflow', { nodeId: node.id }))
    }
    if (node.config.type === 'call-subflow' && node.config.workflowId === graph.workflowId) {
      issues.push(issue('subflow-cycle', { nodeId: node.id }))
    }
    if (node.config.type === 'wait' && node.config.mode !== undefined && node.config.mode !== 'duration' && (typeof node.config.selector === 'string' ? node.config.selector : node.config.selector.value).trim() === '') {
      issues.push(issue('wait-selector-empty', { nodeId: node.id }))
    }
    if (node.config.type === 'call-subflow') {
      const config = node.config
      const child = subflows.find(item => item.workflowId === config.workflowId && item.version === config.workflowVersion)
      const missing = (child?.context?.inputs ?? []).filter(input => {
        if (!input.required || input.defaultValue !== undefined) return false
        const mapping = config.inputMappings?.find(item => item.inputName === input.name)
        return mapping === undefined || (mapping.source.kind === 'literal' && (mapping.source.value === null || (typeof mapping.source.value === 'string' && mapping.source.value.trim() === '')))
      })
      if (missing.length > 0) issues.push({ ...issue('subflow-required-input', { nodeId: node.id }), message: `子流程必填输入未配置：${missing.map(input => input.description || input.name).join('、')}` })
      for (const input of child?.context?.inputs ?? []) {
        const mapping = config.inputMappings?.find(item => item.inputName === input.name)
        if (mapping === undefined) continue
        if (missing.some(item => item.name === input.name)) continue
        const warning = subflowInputTypeWarning(graph, input, mapping.source)
        if (warning !== undefined) issues.push({ ...issue('subflow-input-type-mismatch', { nodeId: node.id }), message: warning })
      }
    }
    if (node.config.type === 'file-download') {
      const config = node.config
      if (!config.selector.trim() || !Number.isFinite(config.timeoutMs) || config.timeoutMs <= 0 || !Number.isFinite(config.maxSizeMb) || config.maxSizeMb < 1 || config.maxSizeMb > 1024 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(config.outputName)) issues.push(issue('file-download-config-invalid', { nodeId: node.id }))
    }
    if (node.config.type === 'api-request') {
      const config = node.config
      if (!validApiUrl(config.url)) issues.push(issue('api-request-url-invalid', { nodeId: node.id }))
      if (!Number.isFinite(config.timeoutMs) || config.timeoutMs <= 0) issues.push(issue('api-request-timeout-invalid', { nodeId: node.id }))
      if ([...(config.queryParams ?? []), ...(config.headers ?? [])].some(item => item.name.trim() === '')) issues.push(issue('api-request-parameter-empty', { nodeId: node.id }))
      if (config.bodyType === 'multipart') {
        const fields = config.formFields ?? []
        if (['GET', 'HEAD'].includes(config.method.toUpperCase()) || fields.length === 0 || fields.some(field => !field.name.trim() || field.type === 'file' && field.value.kind === 'literal' && (field.value.value === '' || field.value.value === null))) {
          issues.push({ ...issue('api-request-body-invalid', { nodeId: node.id }), message: '文件表单需要可携带请求体的方法、字段名称和文件来源' })
        }
      }
      if (config.bodyType === 'binary' && (['GET', 'HEAD'].includes(config.method.toUpperCase()) || config.file === undefined || config.file.kind === 'literal' && (config.file.value === '' || config.file.value === null))) {
        issues.push({ ...issue('api-request-body-invalid', { nodeId: node.id }), message: '文件二进制请求体需要 PUT、POST 或 PATCH 方法，并配置文件变量' })
      }
      const bodyError = config.bodyType === 'multipart' || config.bodyType === 'binary' ? undefined : jsonRequestBodyTemplateError(config.body)
      if (bodyError !== undefined) issues.push({ ...issue('api-request-body-invalid', { nodeId: node.id }), message: bodyError })
    }
    if (node.config.type === 'list-row-action') {
      const config = node.config
      const matchFieldsValid = config.matchFields.length > 0 && config.matchFields.every(field => field.rowSelector.trim() !== '' && field.dataPath.trim() !== '' && (field.readMode !== 'attribute' || (field.attribute ?? '').trim() !== ''))
      const actionsValid = config.matchedActions.every(action => {
        if (action.type === 'type' && action.aiFill?.enabled) return action.selector.trim() !== ''
        if (action.type === 'click') return action.selector.trim() !== ''
        if (action.type === 'upload') return (action.selector.trim() !== '' || (action.triggerSelector ?? '').trim() !== '') && (action.dataPath ?? '').trim() !== ''
        return action.selector.trim() !== '' && (action.value.trim() !== '' || (action.dataPath ?? '').trim() !== '')
      })
      if (config.matchedActions.some(action => action.type === 'type' && action.aiFill?.enabled && !action.aiFill.prompt.trim())) {
        issues.push({ ...issue('list-row-action-invalid', { nodeId: node.id }), message: '列表行操作的 AI 填值需要填写提示词' })
      }
      const deleteEnabled = config.unmatchedMode === 'delete' || config.emptySourceAction === 'delete-all'
      const deleteValid = !deleteEnabled || (config.deleteSelector.trim() !== '' && Number.isFinite(config.maxDeleteCount) && config.maxDeleteCount > 0)
      if (config.rowSelector.trim() === '' || !matchFieldsValid || !actionsValid || !deleteValid || config.outputName.trim() === '') issues.push(issue('list-row-action-invalid', { nodeId: node.id }))
    }
    const declaredTargets = node.config.type === 'page-action'
      ? node.config.steps.filter(step => step.type === 'extract' && step.outputMode === 'declare').map(step => step.type === 'extract' ? step.updateVariable : '')
      : node.config.type === 'code'
        ? node.config.outputs?.filter(output => output.outputMode === 'declare').map(output => output.updateVariable ?? '') ?? []
        : node.config.type === 'agent'
          ? (node.config.outputs ?? []).filter(output => output.outputMode === 'declare').map(output => output.updateVariable ?? '')
          : node.config.type === 'file-download' || node.config.type === 'api-request' || node.config.type === 'api-listen' || node.config.type === 'extract' || node.config.type === 'transform' || node.config.type === 'image-recognition' || node.config.type === 'set-variable'
            ? node.config.outputMode === 'declare' ? [node.config.updateVariable] : []
            : []
    if (declaredTargets.some(name => name === undefined || name.trim() === '')) issues.push(issue('declared-variable-empty', { nodeId: node.id }))
    if (bindingsOf(graph, node.id).some(binding => !bindingOk({...graph,nodes:[...graph.nodes,...externalNodes]}, binding))) {
      issues.push(issue('unknown-binding', { nodeId: node.id }))
    }
  }

  if (starts.length !== 1) issues.push(issue('entry-count'))
  if (ends.length < 1) issues.push(issue('terminal-count'))
  const start = starts[0]
  if (start !== undefined && graph.entryNodeId !== start.id) issues.push(issue('entry-mismatch'))

  const outgoing = new Map<string, number>()
  const incoming = new Map<string, number>()
  const usedOutputs = new Set<string>()
  for (const edge of graph.edges) {
    if (edgeIds.has(edge.id)) issues.push(issue('duplicate-id', { edgeId: edge.id }))
    edgeIds.add(edge.id)
    const source = graph.nodes.find(node => node.id === edge.sourceNodeId)
    const target = graph.nodes.find(node => node.id === edge.targetNodeId)
    if (source === undefined || target === undefined) {
      issues.push(issue('dangling-edge', { edgeId: edge.id }))
      continue
    }
    const ports = source.config.type === 'image-recognition'
      ? [...source.config.cases.map(item => `case-${item.id}`), 'else']
      : source.config.type === 'switch'
      ? [...source.config.cases.map((_, index) => `case-${index}`), 'else']
      : NODE_CATALOG[source.type].flowOutputs.map(port => port.name)
    if (!ports.includes(edge.sourcePort)) issues.push(issue('unknown-port', { edgeId: edge.id }))
    const outputKey = `${edge.sourceNodeId}:${edge.sourcePort}`
    if (usedOutputs.has(outputKey)) issues.push(issue('occupied-output', { edgeId: edge.id }))
    else usedOutputs.add(outputKey)
    outgoing.set(source.id, (outgoing.get(source.id) ?? 0) + 1)
    incoming.set(target.id, (incoming.get(target.id) ?? 0) + 1)
  }

  for (const node of graph.nodes) {
    if (NODE_CATALOG[node.type].flowOutputs.length > 0 && (outgoing.get(node.id) ?? 0) < 1) {
      issues.push(issue('missing-outgoing', { nodeId: node.id }))
    }
    if (node.type !== 'start' && (incoming.get(node.id) ?? 0) < 1) {
      issues.push(issue('missing-incoming', { nodeId: node.id }))
    }
  }

  return issues
}

export function firstIssue(graph: WorkflowGraph, subflows: readonly WorkflowGraph[] = []): ValidationIssue | undefined {
  return validateGraph(graph, subflows)[0]
}

/** Publishing requires every possible exit to be connected and every node to be reachable. */
export function validatePublishConnections(graph: WorkflowGraph, subflows: readonly WorkflowGraph[] = []): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const windowLoops = graph.nodes.filter(node => node.config.type === 'for-each' && node.config.windowExecution)
  if (windowLoops.length) {
    // The unexpanded graph can still be checked while a subflow bundle is loading.
    let runnable = graph
    try { if (subflows.length) runnable = expandSubflows(graph, subflows) }
    catch { /* Subflow validation reports missing or invalid versions separately. */ }
    for (const loop of windowLoops) {
      try { windowLoopBody(runnable, loop.id) }
      catch (error) { issues.push({ ...issue('window-loop-invalid', { nodeId: loop.id }), message: error instanceof Error ? error.message : String(error) }) }
    }
  }
  for (const node of graph.nodes) if (node.config.type === 'approval' && !validApprovalOutputName(approvalOutputName(node.config))) issues.push({ ...issue('declared-variable-empty', { nodeId: node.id }), message: '审核结果变量名无效：请使用英文字母、数字和下划线，且不能以数字开头或使用保留名称' })
  const nodeById = new Map(graph.nodes.map(node => [node.id, node]))
  const edgesBySource = new Map<string, WorkflowGraph['edges'][number][]>()
  for (const edge of graph.edges) {
    const source = nodeById.get(edge.sourceNodeId)
    const target = nodeById.get(edge.targetNodeId)
    if (source === undefined || target === undefined) continue
    if (!NODE_CATALOG[target.type].acceptsIncoming) {
      issues.push({ ...issue('invalid-target', { nodeId: target.id, edgeId: edge.id }), message: `连线不能指向节点「${target.name}」，该节点不接受入线` })
    }
    const edges = edgesBySource.get(edge.sourceNodeId) ?? []
    edges.push(edge)
    edgesBySource.set(edge.sourceNodeId, edges)
  }

  const insideLoop = new Set<string>()
  const insideWindowLoop = new Set<string>()
  for (const loop of graph.nodes.filter(node => node.type === 'for-each')) {
    const inside = loop.config.type === 'for-each' && loop.config.windowExecution ? insideWindowLoop : insideLoop
    const body = (edgesBySource.get(loop.id) ?? []).find(edge => edge.sourcePort === 'body')?.targetNodeId
    const pending = body ? [body] : []
    const seen = new Set<string>()
    while (pending.length) {
      const id = pending.pop()!
      if (seen.has(id) || id === loop.id) continue
      seen.add(id)
      const node = nodeById.get(id)
      if (!node || node.type === 'continue-loop' || node.type === 'end') continue
      inside.add(id)
      for (const edge of edgesBySource.get(id) ?? []) pending.push(edge.targetNodeId)
    }
  }
  for (const approval of graph.nodes.filter(node => node.config.type === 'approval' && node.config.executionMode !== 'blocking' && insideLoop.has(node.id) && !insideWindowLoop.has(node.id))) {
    for (const port of ['approved', 'rejected', 'timeout']) {
      const targetId = (edgesBySource.get(approval.id) ?? []).find(edge => edge.sourcePort === port)?.targetNodeId
      if (!targetId) continue
      const pending: { id: string; pageReady: boolean }[] = [{ id: targetId, pageReady: false }]
      const seen = new Set<string>()
      while (pending.length) {
        const { id, pageReady } = pending.pop()!
        const key = `${id}:${pageReady}`
        if (seen.has(key)) continue
        seen.add(key)
        const node = nodeById.get(id)
        if (!node || node.type === 'continue-loop' || node.type === 'end') continue
        const browserDependent = ['file-download', 'click', 'type', 'extract', 'page-action', 'list-row-action', 'api-listen'].includes(node.type)
          || node.config.type === 'wait' && node.config.mode !== 'duration'
          || node.config.type === 'condition' && node.config.mode === 'element'
        const invalid = node.type === 'approval' || browserDependent && !pageReady || node.type === 'open-page' && node.config.type === 'open-page' && !node.config.url.trim()
        if (invalid) {
          issues.push({ ...issue('deferred-approval-branch-invalid', { nodeId: node.id }), message: `审批「${approval.name}」的「${port}」分支中，节点「${node.name}」不能在独立续跑时使用当前页面；请先打开页面，或将审批方式改为等待审批` })
          break
        }
        const nextPageReady = pageReady || node.type === 'open-page'
        for (const edge of edgesBySource.get(id) ?? []) pending.push({ id: edge.targetNodeId, pageReady: nextPageReady })
      }
    }
  }

  for (const node of graph.nodes) {
    const ports = node.config.type === 'switch'
      ? [...node.config.cases.map((item, index) => ({ name: `case-${index}`, label: item.trim() || `分支 ${index + 1}` })), { name: 'else', label: '否则' }]
      : node.config.type === 'image-recognition'
        ? [...node.config.cases.map((item, index) => ({ name: `case-${item.id}`, label: item.name?.trim() || `分支 ${index + 1}` })), { name: 'else', label: '否则' }]
        : NODE_CATALOG[node.type].flowOutputs
    for (const port of ports) {
      if ((edgesBySource.get(node.id) ?? []).some(edge => edge.sourcePort === port.name)) continue
      issues.push({ ...issue('unconnected-output', { nodeId: node.id }), message: `节点「${node.name}」的「${port.label}」出口没有连接后续节点` })
    }
  }

  const seen = new Set<string>()
  const validEntry = nodeById.get(graph.entryNodeId)?.type === 'start'
  const pending = validEntry ? [graph.entryNodeId] : []
  while (pending.length > 0) {
    const nodeId = pending.pop()!
    if (seen.has(nodeId)) continue
    seen.add(nodeId)
    for (const edge of edgesBySource.get(nodeId) ?? []) pending.push(edge.targetNodeId)
  }
  if (validEntry) for (const node of graph.nodes) {
    if (!seen.has(node.id)) issues.push({ ...issue('unreachable-node', { nodeId: node.id }), message: `节点「${node.name}」无法从开始节点到达，请检查画布连线` })
  }
  return issues
}

export function firstPublishIssue(graph: WorkflowGraph, subflows: readonly WorkflowGraph[] = []): ValidationIssue | undefined {
  return firstIssue(graph, subflows) ?? validatePublishConnections(graph, subflows)[0]
}

/** Root workflows need an initial page for standalone execution; child flows may omit it. */
export function missingStartUrl(graph: WorkflowGraph): boolean {
  const start = graph.nodes.find(node => node.config.type === 'start')
  return start?.config.type !== 'start' || start.config.url.trim() === ''
}
