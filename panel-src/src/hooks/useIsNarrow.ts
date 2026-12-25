import { useEffect, useState } from 'react'

export const NARROW_BP = 520

export function useIsNarrow(): boolean {
  const [narrow, setNarrow] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth <= NARROW_BP : false
  )

  useEffect(() => {
    if (typeof window === 'undefined') return
    const mq = window.matchMedia(`(max-width: ${NARROW_BP}px)`)
    const update = () => setNarrow(mq.matches)
    update()
    if (mq.addEventListener) {
      mq.addEventListener('change', update)
      return () => mq.removeEventListener('change', update)
    }
    // Fallback for older WebKit
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])

  return narrow
}
