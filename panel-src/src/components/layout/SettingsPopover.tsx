import { useEffect, useState } from 'react'
import { dashboardActions, useDashboardStore } from '../../store/useDashboardStore'
import { Icon } from '../icons/Icon'

export default function SettingsPopover() {
  const state = useDashboardStore()
  const settings = state.settings
  const [repoMap, setRepoMap] = useState('{}')
  const [reworkRe, setReworkRe] = useState('')
  const [turns, setTurns] = useState('80')
  const [ghInterval, setGhInterval] = useState('5')

  useEffect(() => {
    if (!state.settingsOpen) return
    setRepoMap(JSON.stringify(settings?.botRepoMap || {}, null, 2))
    setReworkRe(settings?.reworkPattern || '')
    setTurns(String(settings?.highTurnsThreshold || 80))
    setGhInterval(String(settings?.githubRefreshIntervalMin || 5))
  }, [state.settingsOpen, settings])

  if (!state.settingsOpen) return null

  const save = () => {
    let botRepoMap: Record<string, string> = {}
    try {
      const parsed = JSON.parse(repoMap || '{}')
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        botRepoMap = parsed as Record<string, string>
      }
    } catch {
      dashboardActions.showToast('Bot → Repo 映射 JSON 格式无效')
      return
    }
    void dashboardActions.saveSettings({
      botRepoMap,
      reworkPattern: reworkRe.trim(),
      highTurnsThreshold: Number(turns) || 80,
      githubRefreshIntervalMin: Number(ghInterval) || 5
    })
  }

  return (
    <div id="settings-popover" className="popover" role="dialog" aria-label="插件设置">
      <div className="pop-head">
        <span>插件设置</span>
        <button
          id="btn-close-settings"
          className="icon-btn"
          type="button"
          aria-label="关闭"
          onClick={() => dashboardActions.closeSettings()}
        >
          <Icon name="close" size={12} />
        </button>
      </div>
      <div className="pop-field">
        <label htmlFor="set-repo-map">Bot → GitHub 仓库映射 (JSON)</label>
        <textarea
          id="set-repo-map"
          rows={3}
          value={repoMap}
          onChange={(e) => setRepoMap(e.target.value)}
        />
      </div>
      <div className="pop-field">
        <label htmlFor="set-rework-re">返工与同步语义词表 (Regex)</label>
        <input
          id="set-rework-re"
          type="text"
          value={reworkRe}
          onChange={(e) => setReworkRe(e.target.value)}
        />
      </div>
      <div className="pop-field">
        <label htmlFor="set-turns">超高轮次阈值</label>
        <input
          id="set-turns"
          type="number"
          min={10}
          max={2000}
          value={turns}
          onChange={(e) => setTurns(e.target.value)}
        />
      </div>
      <div className="pop-field">
        <label htmlFor="set-gh-interval">GitHub 刷新周期（分钟）</label>
        <input
          id="set-gh-interval"
          type="number"
          min={1}
          max={1440}
          value={ghInterval}
          onChange={(e) => setGhInterval(e.target.value)}
        />
      </div>
      <div className="pop-actions">
        <button id="btn-save-settings" className="expand-tab-btn" type="button" onClick={save}>
          保存
        </button>
      </div>
    </div>
  )
}
