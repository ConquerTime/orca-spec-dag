import type { Node, NodeProps } from '@xyflow/react'
import { Handle, Position } from '@xyflow/react'
import { Icon } from '../../icons/Icon'

export type ExtPortNodeData = {
  kind: 'in' | 'out'
  title: string
  dimmed: boolean
}

export type ExtPortNodeType = Node<ExtPortNodeData, 'extPortNode'>

export default function ExternalPortNode({ data }: NodeProps<ExtPortNodeType>) {
  const { kind, title, dimmed } = data
  const tip =
    kind === 'in'
      ? `外部上游步骤（跨任务/跨 Spec 输入）：${title}`
      : `外部下游步骤（跨任务/跨 Spec 输出）：${title}`
  return (
    <div className={`ext-port-node flow-ext-node${dimmed ? ' dimmed' : ''}`} title={tip}>
      {kind === 'out' ? (
        <Handle type="target" position={Position.Top} />
      ) : (
        <Handle type="source" position={Position.Bottom} />
      )}
      <Icon name="arrow-up-right" size={10} />
      {kind === 'out' ? `→${title.slice(0, 17)}` : title.slice(0, 18)}
    </div>
  )
}
