import { describe, expect, it } from 'vitest'
import { groupLoopLogs } from './loop-logs.ts'

const log = (nodeId: string, nodeName: string, message: string) => ({ nodeId, nodeName, message })

describe('loop log grouping', () => {
  it('separates serial rounds from workflow-level logs and keeps inner rounds separate', () => {
    const logs = [
      log('start', '开始', '加载数据'),
      log('outer', '工单', '开始处理第 1/2 项'),
      log('inner', '明细', '开始处理第 1/1 项'),
      log('work', '填写内容', '第一轮的明细'),
      log('inner', '明细', '开始执行「循环」（节点 ID：inner；第 2 次执行）'),
      log('inner', '明细', '循环列表已处理完，共处理 1 项'),
      log('outer', '工单', '开始处理第 2/2 项'),
      log('work', '填写内容', '第二轮的工单'),
      log('outer', '工单', '循环列表已处理完，共处理 2 项'),
      log('end', '结束', '执行完成'),
    ]
    const result = groupLoopLogs(logs)
    expect(result.overview).toEqual([logs[0], logs[8], logs[9]])
    expect(result.rounds.map(round => [round.loopName, round.index, round.logs.length])).toEqual([
      ['工单', 1, 3], ['明细', 1, 2], ['工单', 2, 2],
    ])
    expect(result.rounds[1]?.parentLabel).toBe('工单 第 1 轮 / ')
  })

  it('keeps interleaved window logs and retries under their own round', () => {
    const logs = [
      log('loop', '批量处理', '第 1/2 轮开始（第 1 次尝试）'),
      log('loop', '批量处理', '第 2/2 轮开始（第 1 次尝试）'),
      log('approve', '第 2/2 轮 / 第 1 次尝试 / 审核', '等待审批'),
      log('work', '第 1/2 轮 / 第 1 次尝试 / 提交', '请求失败'),
      log('loop', '批量处理', '第 1/2 轮第 1 次尝试失败：请求失败'),
      log('work', '第 1/2 轮 / 第 2 次尝试 / 提交', '请求成功'),
      log('loop', '批量处理', '第 2/2 轮审批通过，继续执行本轮'),
      log('loop', '批量处理', '多窗口循环结束：成功 2 项，失败 0 项，未执行 0 项'),
    ]
    const { overview, rounds } = groupLoopLogs(logs)
    expect(overview).toEqual([logs[7]])
    expect(rounds.map(round => round.logs.map(line => line.message))).toEqual([
      [logs[0]?.message, '请求失败', logs[4]?.message, '请求成功'],
      [logs[1]?.message, '等待审批', logs[6]?.message],
    ])
    expect(rounds[0]?.logs.at(-1)?.nodeName).toBe('提交')
  })

  it('does not mix rounds from separate parallel tasks with identical loop names', () => {
    const logs = [
      log('tasks', '并行处理', '任务「A」开始（第 1 次尝试）'),
      log('tasks', '并行处理', '任务「B」开始（第 1 次尝试）'),
      log('loopA', '并行处理 / A / 循环', '开始处理第 1/1 项'),
      log('loopB', '并行处理 / B / 循环', '开始处理第 1/1 项'),
      log('workA', '并行处理 / A / 操作', '甲'),
      log('workB', '并行处理 / B / 操作', '乙'),
    ]
    const { rounds } = groupLoopLogs(logs)
    expect(rounds.map(round => round.logs.at(-1)?.message)).toEqual(['甲', '乙'])
    expect(rounds[0]?.loopKey).not.toBe(rounds[1]?.loopKey)
  })

  it('groups the simulated window logs used when no browser driver is available', () => {
    const logs = [
      log('loop', '模拟循环', '多窗口循环试运行：模拟 2 项，并发上限 2'),
      log('loop', '模拟循环', '第 1 轮 / 提取数据：得到第一项'),
      log('loop', '模拟循环', '第 2 轮 / 提取数据：得到第二项'),
    ]
    const { overview, rounds } = groupLoopLogs(logs)
    expect(overview).toEqual([logs[0]])
    expect(rounds.map(round => round.logs[0]?.message)).toEqual(['得到第一项', '得到第二项'])
  })
})
