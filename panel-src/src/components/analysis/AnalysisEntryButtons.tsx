import { useEffect, useRef, useState } from 'react'
import type { SnapshotScopeRequest } from '../../../../plugin/src/protocol'
import { ANALYSIS_QUESTION_TYPES, type AnalysisQuestionType } from '../../lib/analysisQuestion'
import { dashboardActions, type AnalysisEntryTarget } from '../../store/useDashboardStore'

type Props = {
  /** 已完成 entityKind/botName/projectKey 上下文的固定范围。 */
  scope: SnapshotScopeRequest
  label: string
}

export default function AnalysisEntryButtons({ scope, label }: Props) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    function onDocClick(e: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  function openAnalysis(questionType: AnalysisQuestionType) {
    const target: AnalysisEntryTarget = {
      ...scope,
      label,
      questionType
    }
    setOpen(false)
    dashboardActions.openAnalysis(target)
  }

  return (
    <div className="analysis-entry" ref={rootRef} data-analysis-entry={scope.kind}>
      <button
        className="analysis-primary-btn"
        type="button"
        data-analysis-action="comprehensive"
        title={`对${label}发起独立 AI 综合复盘`}
        onClick={() => openAnalysis('综合复盘')}
      >
        AI 分析
      </button>
      <div className="analysis-entry-menu-wrap">
        <button
          className="analysis-secondary-btn"
          type="button"
          aria-haspopup="menu"
          aria-expanded={open}
          data-analysis-action="specialised"
          onClick={() => setOpen((v) => !v)}
        >
          专项分析 ▾
        </button>
        {open ? (
          <div className="analysis-entry-menu" role="menu" aria-label="专项分析问题">
            {ANALYSIS_QUESTION_TYPES.filter((q) => q !== '综合复盘').map((q) => (
              <button
                key={q}
                role="menuitem"
                type="button"
                data-analysis-question={q}
                onClick={() => openAnalysis(q)}
              >
                {q}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  )
}
