import { strict as assert } from 'node:assert'
import type { TestWorker } from 'orca/testing'
import { readPanelResponse, type ResponsePart } from '../src/panelResponse.ts'

export async function collectResponse<T>(worker: TestWorker, first: T): Promise<T> {
  const wire = (value: unknown) => {
    const json = JSON.stringify(value)
    assert.ok(Buffer.byteLength(json) <= 500 * 1024)
    return JSON.parse(json) as ResponsePart
  }
  const start = wire(first)
  assert.equal(start.offset, 0)
  assert.equal(start.more, true)
  const cursor = { responseId: start.responseId, offset: start.text.length }
  const caller = { panel: 'spec-dag' }
  await assert.rejects(worker.request('panel.response.next', cursor, { panel: 'other' }), /失效/)
  await assert.rejects(worker.request('panel.response.next', { ...cursor, offset: 0 }, caller), /失效/)
  const result = await readPanelResponse<T>(start, async (input) =>
    wire(await worker.request('panel.response.next', input, caller))
  )
  await assert.rejects(worker.request('panel.response.next', cursor, caller), /失效/)
  return result
}
