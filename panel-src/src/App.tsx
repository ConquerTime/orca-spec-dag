import { useEffect, useState } from 'react'
import { useIsNarrow } from './hooks/useIsNarrow'
import { dashboardActions, useDashboardStore } from './store/useDashboardStore'
import WideShell from './components/layout/WideShell'
import NarrowSidebarView from './components/narrow/NarrowSidebarView'
import AnalysisChatDialog from './components/analysis/AnalysisChatDialog'

export default function App() {
  const state = useDashboardStore()
  const narrow = useIsNarrow()

  useEffect(() => {
    void dashboardActions.boot()
    return () => dashboardActions.dispose()
  }, [])

  useEffect(() => {
    document.documentElement.classList.toggle('dark', state.theme === 'dark')
    document.documentElement.classList.toggle('light', state.theme === 'light')
  }, [state.theme])

  return (
    <>
      {!state.booted ? (
        <div id="loading-screen" className="loading-screen" role="status" aria-live="polite">
          <div className="spinner" aria-hidden="true" />
          <div id="loading-text">{state.bootError || '正在加载需求交付图…'}</div>
        </div>
      ) : narrow ? (
        <NarrowSidebarView />
      ) : (
        <WideShell />
      )}
      {state.analysisOpen ? <AnalysisChatDialog /> : null}
      {state.toast ? (
        <div id="toast" className="toast" role="status" aria-live="polite">
          {state.toast}
        </div>
      ) : null}
    </>
  )
}
