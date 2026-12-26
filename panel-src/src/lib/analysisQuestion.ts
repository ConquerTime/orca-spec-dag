export const ANALYSIS_QUESTION_TYPES = ['综合复盘', '耗时', 'Token', '编排', '重复劳动', '自定义问题'] as const

export type AnalysisQuestionType = (typeof ANALYSIS_QUESTION_TYPES)[number]

const FOCUS_PROMPTS: Record<AnalysisQuestionType, string> = {
  综合复盘: '综合复盘本次交付：先列结论，再解释耗时、Token 与原因，并给出可验证的建议。',
  耗时: '只分析耗时：区分交付、处理、编排、执行与累计派发，指出影响交付的最长环节。',
  Token: '只分析 Token：拆分新增输入、缓存读写、输出与协调开销，指出用量集中位置与证据。',
  编排: '只分析编排：检查依赖、并行机会、等待与协调瓶颈，给出可验证的调整建议。',
  重复劳动: '只分析重复劳动：列出有证据的重试、重复调用或返工线索，说明依据与不确定性。',
  自定义问题: '按分析范围复盘本次交付。'
}

export function buildQuestionPrompt(
  questionType: AnalysisQuestionType,
  question: string,
  scopeLabel: string
): string {
  const scope = scopeLabel.trim() ? `范围：${scopeLabel.trim()}。` : ''
  if (questionType === '自定义问题' && question.trim()) {
    return `$analyze-task ${scope}请围绕以下问题复盘：${question.trim()} 先给结论，再列证据并区分已验证事实、合理推断与数据不足。`
  }
  return `$analyze-task ${scope}${FOCUS_PROMPTS[questionType]} 区分已验证事实、合理推断与数据不足。`
}
