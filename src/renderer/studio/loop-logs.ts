interface LogLine {
  readonly nodeId: string
  readonly nodeName: string
  readonly message: string
}

interface Round<T> {
  readonly id: string
  readonly loopKey: string
  readonly loopName: string
  readonly index: number
  readonly parentLabel: string
  readonly logs: T[]
}

interface LogScope<T> {
  readonly serial: Array<{ nodeId: string; round: Round<T> }>
  readonly parent?: Round<T>
  window?: { nodeId: string; name: string }
}

const WINDOW_BODY = /^第 (\d+)\/\d+ 轮 \/ 第 \d+ 次尝试 \/ /
const WINDOW_STEP = /^第 (\d+)\/\d+ 轮(?:开始（|审批|执行(?:成功|失败)|第 \d+ 次尝试失败)/
const SERIAL_STEP = /^(?:开始处理第|试运行第) (\d+)\/\d+ 项$/
const SIMULATED_WINDOW_ROUND = /^第 (\d+) 轮 \/ ([^：\n]+)：([\s\S]*)$/
const SERIAL_BOUNDARY = /^(?:开始执行「循环」|循环.*，共处理 \d+ 项|出口「done」)/

/** Group the round markers already recorded by the runner, including historical runs. */
export function groupLoopLogs<T extends LogLine>(logs: readonly T[]) {
  const overview: T[] = []
  const rounds = new Map<string, Round<T>>()
  const scopes = new Map<string, LogScope<T>>([['', { serial: [] }]])
  const simulatedLoops = new Set<string>()

  function roundFor(scopeName: string, loopId: string, loopName: string, index: number, parent?: Round<T>): Round<T> {
    const loopKey = JSON.stringify([scopeName, parent?.id, loopId])
    const id = JSON.stringify([loopKey, index])
    let round = rounds.get(id)
    if (!round) {
      round = { id, loopKey, loopName, index, parentLabel: parent ? `${parent.parentLabel}${parent.loopName} 第 ${parent.index} 轮 / ` : scopeName, logs: [] }
      rounds.set(id, round)
    }
    return round
  }

  for (const line of logs) {
    let scopeName = ''
    for (const name of scopes.keys()) {
      if (name.length > scopeName.length && line.nodeName.startsWith(name)) scopeName = name
    }
    const scope = scopes.get(scopeName)!
    const displayName = line.nodeName.slice(scopeName.length)
    const serialPosition = scope.serial.findIndex(frame => frame.nodeId === line.nodeId)
    const serialStep = SERIAL_STEP.exec(line.message)
    if (serialPosition >= 0 && (serialStep || SERIAL_BOUNDARY.test(line.message))) scope.serial.splice(serialPosition)
    const parent = scope.serial.at(-1)?.round ?? scope.parent
    // Parallel tasks prefix their child log names with the task path.
    const task = /^任务「(.+?)」开始（第 \d+ 次尝试）$/.exec(line.message)
    if (task) {
      const taskScope = `${line.nodeName} / ${task[1]} / `
      scopes.set(taskScope, { serial: [], parent })
    }

    if (serialStep) {
      const round = roundFor(scopeName, line.nodeId, displayName, Number(serialStep[1]), parent)
      scope.serial.push({ nodeId: line.nodeId, round })
      round.logs.push(line)
      continue
    }

    const windowStep = WINDOW_STEP.exec(line.message)
    if (windowStep && !WINDOW_BODY.test(displayName)) {
      scope.window = { nodeId: line.nodeId, name: displayName }
      roundFor(scopeName, line.nodeId, displayName, Number(windowStep[1]), parent).logs.push(line)
      continue
    }

    const windowBody = WINDOW_BODY.exec(displayName)
    if (windowBody) {
      const loop = scope.window
      const round = roundFor(scopeName, loop?.nodeId ?? '', loop?.name ?? '循环', Number(windowBody[1]), parent)
      round.logs.push({ ...line, nodeName: scopeName + displayName.slice(windowBody[0].length) })
      continue
    }

    if (line.message.startsWith('多窗口循环试运行：')) simulatedLoops.add(line.nodeId)
    const simulated = simulatedLoops.has(line.nodeId) ? SIMULATED_WINDOW_ROUND.exec(line.message) : null
    if (simulated) {
      const round = roundFor(scopeName, line.nodeId, displayName, Number(simulated[1]), parent)
      round.logs.push({ ...line, nodeName: simulated[2]!, message: simulated[3]! })
      continue
    }

    if (/^多窗口循环结束：/.test(line.message)) scope.window = undefined
    const destination = parent?.logs ?? overview
    destination.push(line)
  }

  return { overview, rounds: [...rounds.values()] }
}
