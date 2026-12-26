import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import { DEFAULT_SETTINGS } from '../src/protocol.ts'
import { computeRequirementQuality } from '../src/quality.ts'
import { qualityFixture } from './requirementDetailFixture.ts'

test('requirement quality separates first result, final state, fixes and reopen while excluding unaccepted units from the first-pass denominator', () => {
  const fx = qualityFixture()
  const quality = computeRequirementQuality({
    lane: fx.lane,
    tasks: fx.tasks,
    bundle: fx.bundle,
    tokenResult: fx.tokenResult,
    ghGraph: fx.ghGraph,
    settings: DEFAULT_SETTINGS
  })

  assert.equal(quality.units.length, 5)
  const byIssue = new Map(quality.units.map((u) => [u.issueNumber, u]))

  const a = byIssue.get(101)!
  assert.equal(a.finalState, 'completed')
  assert.equal(a.firstResult, 'passed')
  assert.equal(a.firstResultAt, Math.round(Date.parse('2026-12-25T09:40:00+00:00') / 1000))
  assert.equal(a.countedInDenominator, true)
  assert.equal(a.countedInNumerator, true)
  assert.equal(a.fixes, 0)
  assert.equal(a.reviewRounds, 1)
  assert.equal(a.testState, 'passed')
  assert.notEqual(a.reopened, 'reopened')
  assert.equal(a.reopenNote.length > 0, true)

  const b = byIssue.get(102)!
  assert.equal(b.finalState, 'completed')
  assert.equal(b.firstResult, 'passed')
  assert.equal(b.fixes, 1)
  assert.equal(b.fixesAfterAcceptance, 0)
  assert.equal(b.countedInDenominator, true)
  assert.equal(b.countedInNumerator, false)
  assert.equal(b.firstPass, 'not_first_pass')

  // 后续 GitHub 关闭不会改写首轮验收失败。
  const c = byIssue.get(103)!
  assert.equal(c.finalState, 'completed')
  assert.equal(c.firstResult, 'failed')
  assert.equal(c.countedInDenominator, true)
  assert.equal(c.countedInNumerator, false)
  assert.equal(c.firstPass, 'failed_first')

  const d = byIssue.get(104)!
  assert.equal(d.finalState, 'in_progress')
  assert.equal(d.firstResult, 'unaccepted')
  assert.equal(d.countedInDenominator, false)
  assert.equal(d.excludedReason, '未验收')

  const e = byIssue.get(105)!
  assert.equal(e.finalState, 'completed')
  assert.equal(e.firstResult, 'missing')
  assert.equal(e.countedInDenominator, false)
  assert.ok(e.excludedReason && e.excludedReason.includes('历史缺失'))

  assert.equal(quality.summary.unitCount, 5)
  assert.equal(quality.summary.denominator, 3)
  assert.equal(quality.summary.numerator, 1)
  assert.equal(quality.summary.firstPassPct, 33.3)
  assert.equal(quality.summary.unacceptedCount, 1)
  assert.equal(quality.summary.missingAcceptanceCount, 1)
  assert.equal(quality.summary.fixes, 1)
  assert.equal(quality.summary.reviewRounds, 1)
  assert.equal(quality.summary.tests.passed, 1)
  assert.equal(quality.summary.reopenUnknown, 5)
})
