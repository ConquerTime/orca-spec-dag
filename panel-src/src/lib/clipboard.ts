export async function copyToClipboard(text: string, container?: HTMLElement): Promise<boolean> {
  if (!text) return false
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // fall through to legacy copy
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    // 原生 dialog 打开时，外部节点不能获得选区。
    const focused = document.activeElement
    const parent = container ?? document.body
    parent.appendChild(area)
    try {
      area.select()
      return document.execCommand('copy')
    } finally {
      area.remove()
      if (focused instanceof HTMLElement) focused.focus({ preventScroll: true })
    }
  } catch {
    return false
  }
}
