import { useEffect, useState } from 'react'

/** Returns true for 1.2s whenever a new focus nonce arrives (retriggers flashGlow). */
export function useFlash(nonce: number | null | undefined): boolean {
  const [on, setOn] = useState(false)
  useEffect(() => {
    if (!nonce) return
    setOn(true)
    const timer = setTimeout(() => setOn(false), 1200)
    return () => clearTimeout(timer)
  }, [nonce])
  return on
}
