// Zero-dependency inline SVG icon registry (migrated from plugin/panel/icons.js).

import type { AlertKind, NodeStatus, StepCategory, TokenProvenance } from '../../../../plugin/src/protocol'

const PATHS: Record<string, string> = {
  // 5-state status icons
  'check-circle': '<circle cx="12" cy="12" r="9"/><path d="m8.5 12.2 2.4 2.4 4.8-5.1"/>',
  play: '<polygon points="7 5 19 12 7 19 7 5"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.2 2"/>',
  eye: '<path d="M2 12s3.8-6.5 10-6.5S22 12 22 12s-3.8 6.5-10 6.5S2 12 2 12Z"/><circle cx="12" cy="12" r="2.7"/>',
  'x-octagon':
    '<polygon points="7.8 2.5 16.2 2.5 21.5 7.8 21.5 16.2 16.2 21.5 7.8 21.5 2.5 16.2 2.5 7.8 7.8 2.5"/><path d="m9.2 9.2 5.6 5.6M14.8 9.2l-5.6 5.6"/>',
  ban: '<circle cx="12" cy="12" r="9"/><path d="m5.7 5.7 12.6 12.6"/>',
  lock: '<rect x="4.5" y="10.5" width="15" height="10.5" rx="2"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/>',
  'circle-dashed': '<circle cx="12" cy="12" r="9" stroke-dasharray="3.5 3"/>',

  // Step category icons
  code: '<path d="m8 8-4.5 4L8 16M16 8l4.5 4-4.5 4M13.5 5l-3 14"/>',
  hammer: '<path d="m14.5 4.5 5 5-2 2-5-5 2-2Z"/><path d="m12.5 6.5-8 8 3 3 8-8"/><path d="m3 21 3.5-3.5"/>',
  'shield-check':
    '<path d="M12 2.8 4.5 6v5.5c0 4.8 3.2 8.2 7.5 9.7 4.3-1.5 7.5-4.9 7.5-9.7V6L12 2.8Z"/><path d="m8.8 12.2 2.2 2.2 4.3-4.6"/>',
  search: '<circle cx="10.8" cy="10.8" r="6.8"/><path d="m15.8 15.8 4.7 4.7"/>',
  'rotate-ccw': '<path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.2L3.5 8.5"/><path d="M3.5 3.8v4.7h4.7"/>',
  'git-branch':
    '<circle cx="6.5" cy="6" r="2.2"/><circle cx="17.5" cy="7.5" r="2.2"/><circle cx="6.5" cy="18" r="2.2"/><path d="M6.5 8.2v7.6M17.5 9.7c0 3.5-4 4.2-11 4.2"/>',
  layers:
    '<polygon points="12 3 2.5 7.8 12 12.6 21.5 7.8 12 3"/><path d="m2.5 12.2 9.5 4.8 9.5-4.8M2.5 16.4l9.5 4.8 9.5-4.8"/>',
  'alert-triangle': '<path d="M12 3.2 2.5 20h19L12 3.2Z"/><path d="M12 9.5v4.5M12 17h.01"/>',
  'arrow-up-right': '<path d="M7 17 17 7M9 7h8v8"/>',

  // Micro-badges & provenance
  'git-merge':
    '<circle cx="6.5" cy="5.5" r="2.2"/><circle cx="6.5" cy="18.5" r="2.2"/><circle cx="17.5" cy="16.5" r="2.2"/><path d="M6.5 7.7v8.6M8.7 6.5c4.5 0 8.8 3.2 8.8 7.8"/>',
  'git-compare':
    '<circle cx="6" cy="6" r="2.2"/><circle cx="18" cy="18" r="2.2"/><path d="M6 8.2v6.3a3 3 0 0 0 3 3h2.5M18 15.8V9.5a3 3 0 0 0-3-3h-2.5"/><path d="m10 15.2 2.3 2.3L10 19.8M14 8.8l-2.3-2.3L14 4.2"/>',
  flame:
    '<path d="M12 2.5c3.5 3.6 6.5 6.8 6.5 11.1a6.5 6.5 0 1 1-13 0c0-2.6 1.2-4.8 2.8-6.7.2 1.8 1.2 2.9 2.4 3-.4-2.8.2-5.4 1.3-7.4Z"/>',
  hand: '<path d="M18 11V6.5a1.5 1.5 0 0 0-3 0V11M15 10.5V4.8a1.5 1.5 0 0 0-3 0V11M12 10.5V5.5a1.5 1.5 0 0 0-3 0v7.8L6.8 11a1.5 1.5 0 0 0-2.2 2l4.4 5.8a4 4 0 0 0 3.2 1.7h2.3a4.5 4.5 0 0 0 4.5-4.5v-5a1.5 1.5 0 0 0-3 0Z"/>',
  'user-check': '<circle cx="9" cy="7.5" r="3.5"/><path d="M3 19.5c0-3.2 2.7-5.5 6-5.5s6 2.3 6 5.5"/><path d="m16 12.2 2 2 3.8-4"/>',
  target: '<circle cx="12" cy="12" r="8.8"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/>',
  split: '<path d="M16 3h5v5M8 3H3v5M12 21v-8.3L3.5 4.2M20.5 4.2 14.2 10.5"/>',
  approx:
    '<path d="M4.5 9.5c2-2.6 4.8-2.6 7.5 0s5.5 2.6 7.5 0M4.5 15c2-2.6 4.8-2.6 7.5 0s5.5 2.6 7.5 0"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.6 9.3a2.6 2.6 0 1 1 3.7 2.4c-.9.4-1.3 1-1.3 2v.4M12 17h.01"/>',
  cycle:
    '<path d="M20 6v5h-5M4 18v-5h5"/><path d="M19.2 11A7.5 7.5 0 0 0 6.8 6.8L4 9.5M4.8 13a7.5 7.5 0 0 0 12.4 4.2L20 14.5"/>',

  // Chrome & navigation
  folder: '<path d="M3 6.5a2 2 0 0 1 2-2h4.2l2 2.2H19a2 2 0 0 1 2 2v8.8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6.5Z"/>',
  terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>',
  'external-link':
    '<path d="M14 4h6v6M20 4 10.5 13.5M18 14v5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 19V7.5A1.5 1.5 0 0 1 5.5 6H10"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.2-5.5L20 8.8"/><path d="M20 3.5v5.3h-5.3"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M18.7 5.3l-1.6 1.6M6.9 17.1l-1.6 1.6"/>',
  moon: '<path d="M20 14.3A8.2 8.2 0 0 1 9.7 4a8.2 8.2 0 1 0 10.3 10.3Z"/>',
  'panel-left': '<rect x="3" y="4" width="18" height="16" rx="2"/><line x1="9" y1="4" x2="9" y2="20"/>',
  'panel-right': '<rect x="3" y="4" width="18" height="16" rx="2"/><line x1="15" y1="4" x2="15" y2="20"/>',
  maximize: '<path d="M14.5 3.5h6v6M20.5 3.5 13.2 10.8M9.5 20.5h-6v-6M3.5 20.5l7.3-7.3"/>',
  'zoom-in': '<circle cx="10.8" cy="10.8" r="6.8"/><path d="m15.8 15.8 4.7 4.7M10.8 7.8v6M7.8 10.8h6"/>',
  'zoom-out': '<circle cx="10.8" cy="10.8" r="6.8"/><path d="m15.8 15.8 4.7 4.7M7.8 10.8h6"/>',
  fit: '<path d="M4 9V5.5A1.5 1.5 0 0 1 5.5 4H9M15 4h3.5A1.5 1.5 0 0 1 20 5.5V9M20 15v3.5a1.5 1.5 0 0 1-1.5 1.5H15M9 20H5.5A1.5 1.5 0 0 1 4 18.5V15"/>',
  settings:
    '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z"/>',
  'chevron-down': '<path d="m6 9 6 6 6-6"/>',
  'chevron-left': '<path d="m15 6-6 6 6 6"/>',
  'chevron-right': '<path d="m9 6 6 6-6 6"/>',
  bot: '<rect x="4" y="7" width="16" height="12" rx="3"/><path d="M12 3v4M8.8 12.2v1.6M15.2 12.2v1.6M9.5 16h5"/>',
  history:
    '<path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.2L3.5 8.5"/><path d="M3.5 3.8v4.7h4.7M12 7.5v4.8l3.2 1.8"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  unfold: '<path d="m7 9 5-5 5 5M7 15l5 5 5-5"/>',
  fold: '<path d="m7 4 5 5 5-5M7 20l5-5 5 5"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01"/>',
  zap: '<polygon points="13 2 3.5 14 11.5 14 11 22 20.5 10 12.5 10 13 2"/>',
  filter: '<polygon points="3 4 21 4 14 12.8 14 19 10 21 10 12.8 3 4"/>'
}

export function Icon({
  name,
  size = 14,
  className
}: {
  name: string
  size?: number
  className?: string
}) {
  if (name === 'pulse-dot') {
    const px = Math.max(6, Math.round(size * 0.62))
    return (
      <span
        className={['live-pulse-dot', className].filter(Boolean).join(' ')}
        style={{ width: px, height: px }}
        aria-hidden="true"
      />
    )
  }
  const inner = PATHS[name] || PATHS.help
  const cls = className ? `ico ${className}` : 'ico'
  return (
    <svg
      className={cls}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: inner }}
    />
  )
}

export function statusIcon(status: NodeStatus | string): string {
  switch (status) {
    case 'completed':
      return 'check-circle'
    case 'in_progress':
      return 'pulse-dot'
    case 'ready':
      return 'clock'
    case 'failed':
      return 'x-octagon'
    case 'blocked':
      return 'ban'
    default:
      return 'lock'
  }
}

export function categoryIcon(cat: StepCategory | string): string {
  switch (cat) {
    case 'core_dev':
      return 'code'
    case 'core_review':
      return 'shield-check'
    case 'core_accept':
      return 'user-check'
    case 'rework_fix':
      return 'rotate-ccw'
    case 'rework_review':
      return 'search'
    case 'sync_wave':
      return 'git-branch'
    case 'isolated_wave':
      return 'layers'
    case 'unclassified':
      return 'help'
    default:
      return 'zap'
  }
}

export function provenanceIcon(prov: TokenProvenance | string): string {
  switch (prov) {
    case 'exact_exclusive':
      return 'target'
    case 'exact_window_split':
      return 'split'
    case 'interval_approx':
      return 'approx'
    case 'unknown_missing':
      return 'help'
    default:
      return 'circle-dashed'
  }
}

export function alertIcon(kind: AlertKind | string): string {
  switch (kind) {
    case 'task_failed':
      return 'x-octagon'
    case 'cross_spec_block':
      return 'ban'
    case 'item_waiting':
      return 'hand'
    case 'agent_waiting':
      return 'user-check'
    case 'dangling_ready':
      return 'clock'
    case 'pr_conflict':
      return 'git-merge'
    case 'pr_ready_merge':
      return 'check-circle'
    case 'high_rework':
    case 'high_turns':
      return 'flame'
    default:
      return 'alert-triangle'
  }
}
