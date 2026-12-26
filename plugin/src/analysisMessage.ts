import type { AnalysisChatInput } from './protocol.ts'
import { sanitizeText } from './textSanitize.mjs'

// 面板复制、发送预览与 Worker 投递共用同一套脱敏和长度限制。
export function buildCopyText(input: AnalysisChatInput): string {
  const prompt = sanitizeText(String(input.prompt ?? '').trim(), 8000)
  const summary = sanitizeText(String(input.summary ?? '').trim(), 16000)
  const scope = sanitizeText(typeof input.scopeLabel === 'string' ? input.scopeLabel.trim() : null, 200)
  const questionType = sanitizeText(typeof input.questionType === 'string' ? input.questionType.trim() : null, 80)
  const question = sanitizeText(typeof input.question === 'string' ? input.question.trim() : null, 2000)
  const parts: string[] = []
  const header: string[] = []
  if (scope) header.push(`【分析范围】${scope}`)
  if (questionType) header.push(`【问题类型】${questionType}`)
  if (question) header.push(`【问题】${question}`)
  const versions = typeof input.snapshotId === 'string' && input.snapshotId.trim()
    ? `【固定版本】${sanitizeText(input.snapshotId, 160)} rev ${Number(input.revision) || 1}`
    : null
  if (versions) header.push(versions)
  if (header.length > 0) parts.push(header.join('\n'))
  if (prompt) parts.push(prompt)
  if (summary) parts.push(`【脱敏摘要】\n${summary}`)
  return parts.join('\n\n')
}
