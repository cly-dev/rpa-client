import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { groupLoopLogs } from './loop-logs.ts'

interface Props<T> {
  readonly logs: readonly T[]
  readonly followLatest?: boolean
  readonly heading?: (visible: readonly T[]) => ReactNode
  readonly children: (visible: readonly T[], key: string) => ReactNode
}

export function LoopLogTabs<T extends { nodeId: string; nodeName: string; message: string }>({ logs, followLatest, heading, children }: Props<T>): ReactNode {
  const [selected, setSelected] = useState<string>()
  const id = useId()
  const tabList = useRef<HTMLDivElement>(null)
  const { overview, rounds } = useMemo(() => groupLoopLogs(logs), [logs])
  const singleLoop = rounds.every(round => round.loopKey === rounds[0]?.loopKey && !round.parentLabel)
  const tabs = [
    { id: 'overview', label: '流程日志', logs: overview },
    ...rounds.map(round => ({
      ...round,
      label: `${singleLoop ? '' : `${round.parentLabel}${round.loopName} · `}第 ${round.index} 轮`,
    })),
  ]
  const current = tabs.findIndex(tab => tab.id === selected)
  const activeIndex = current >= 0 ? current : followLatest ? tabs.length - 1 : 1
  const active = tabs[activeIndex]
  useEffect(() => {
    const list = tabList.current
    const button = list?.querySelector<HTMLButtonElement>('[aria-selected="true"]')
    if (!list || !button) return
    const left = button.offsetLeft
    const right = left + button.offsetWidth
    if (left < list.scrollLeft) list.scrollLeft = left
    else if (right > list.scrollLeft + list.clientWidth) list.scrollLeft = right - list.clientWidth
  }, [active?.id])

  if (rounds.length < 2 || active === undefined) return <>{heading?.(logs)}{children(logs, 'all')}</>
  return <>
    {heading?.(active.logs)}
    <div className="loop-log-tabs" ref={tabList} role="tablist" aria-label="循环轮次">
      {tabs.map((tab, index) => <button key={tab.id} type="button" role="tab"
        id={`${id}-${index}`} aria-controls={`${id}-panel`} aria-selected={index === activeIndex} tabIndex={index === activeIndex ? 0 : -1}
        onClick={() => setSelected(tab.id)}
        onKeyDown={event => {
          const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length
            : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length
            : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1
          if (next < 0) return
          event.preventDefault()
          setSelected(tabs[next]!.id)
          document.getElementById(`${id}-${next}`)?.focus()
        }}>
        {tab.label}<small>{tab.logs.length}</small>
      </button>)}
    </div>
    <div className="loop-log-tabpanel" role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${activeIndex}`}>
      {children(active.logs, active.id)}
    </div>
  </>
}
