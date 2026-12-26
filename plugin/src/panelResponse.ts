// 传输分段与业务分页相互独立。只在收到同一响应的最后一段后交付数据。
export type ResponsePart = {
  responseId: string
  offset: number
  text: string
  more: boolean
}

export async function readPanelResponse<T>(
  first: T | ResponsePart,
  next: (input: { responseId: string; offset: number }) => Promise<ResponsePart>
): Promise<T> {
  if (!first || typeof first !== 'object' || !('responseId' in first) || !('more' in first)) return first as T
  const parts: string[] = []
  let offset = 0
  let part = first as ResponsePart
  for (;;) {
    if (part.responseId !== first.responseId || part.offset !== offset || !part.text) {
      throw new Error('面板数据分段不连续，请刷新重试。')
    }
    parts.push(part.text)
    if (!part.more) return JSON.parse(parts.join('')) as T
    offset += part.text.length
    part = await next({ responseId: part.responseId, offset })
  }
}
