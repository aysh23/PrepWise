import test from 'node:test'
import assert from 'node:assert/strict'
import { mapTimetableSessions, requestStudyPlan } from './planGenerationService.js'

test('maps backend activityType and preserves session fields', () => {
  const sessions = mapTimetableSessions([{
    date: '2099-12-21',
    startTime: '09:00',
    endTime: '10:00',
    subject: 'Calculus',
    topic: 'Integration',
    activityType: 'Learning',
    duration: 60,
  }])

  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].type, 'Learning')
  assert.equal(sessions[0].duration, 60)
  assert.equal(sessions[0].completed, false)
  assert.equal(sessions[0].subject, 'Calculus')
  assert.ok(sessions[0].id)
})

test('returns no mapped sessions for an invalid timetable shape', () => {
  assert.deepEqual(mapTimetableSessions(null), [])
  assert.deepEqual(mapTimetableSessions([]), [])
})

test('accepts only a successful validated nonempty API response', async () => {
  const originalFetch = globalThis.fetch
  let requestedUrl
  globalThis.fetch = async (url) => {
    requestedUrl = url
    return {
      ok: true,
      json: async () => ({
        success: true,
        data: {
          analysis: { subjects: [] },
          timetable: [{
            date: '2099-12-21',
            startTime: '09:00',
            endTime: '10:00',
            subject: 'Calculus',
            topic: 'Integration',
            activityType: 'Learning',
            duration: 60,
          }],
          validation: { valid: true, errors: [], warnings: [] },
          generation: { model: 'test-model', refinementAttempts: 0 },
        },
      }),
    }
  }

  try {
    const result = await requestStudyPlan({
      subjects: [],
      exams: [],
      availability: {},
      preferences: {},
    })
    assert.equal(result.ok, true)
    assert.equal(result.sessions.length, 1)
    assert.equal(requestedUrl, 'http://localhost:3001/api/study-plans/generate')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('preserves a meaningful API error response', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: false,
    json: async () => ({
      success: false,
      code: 'AI_GENERATION_NOT_CONFIGURED',
      message: 'AI timetable generation is not configured.',
    }),
  })

  try {
    const result = await requestStudyPlan({
      subjects: [],
      exams: [],
      availability: {},
      preferences: {},
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'AI_GENERATION_NOT_CONFIGURED')
    assert.match(result.message, /not configured/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('shows timetable validation failures returned by the backend', async () => {
  const originalFetch = globalThis.fetch
  const validationErrors = [
    'Missing topic coverage: Calculus - Integration',
    'Session 1: scheduled after the latest examination for Physics',
    '2099-12-21: insufficient break between consecutive sessions',
    'Session 4: scheduled on unavailable day Sunday',
  ]
  globalThis.fetch = async () => ({
    ok: false,
    json: async () => ({
      success: false,
      code: 'TIMETABLE_VALIDATION_FAILED',
      message: 'The study timetable could not be validated successfully. No timetable was returned.',
      details: {
        validation: { valid: false, errors: validationErrors, warnings: [] },
        refinementAttempts: 1,
      },
    }),
  })

  try {
    const result = await requestStudyPlan({
      subjects: [],
      exams: [],
      availability: {},
      preferences: {},
    })
    assert.equal(result.ok, false)
    assert.match(result.message, /Missing topic coverage: Calculus - Integration/)
    assert.match(result.message, /insufficient break between consecutive sessions/)
    assert.match(result.message, /\(1 more\)/)
    assert.doesNotMatch(result.message, /scheduled on unavailable day Sunday/)
    assert.deepEqual(result.details.validation.errors, validationErrors)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('rejects an invalid or empty successful payload', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      success: true,
      data: {
        timetable: [],
        validation: { valid: true, errors: [], warnings: [] },
      },
    }),
  })

  try {
    const result = await requestStudyPlan({
      subjects: [],
      exams: [],
      availability: {},
      preferences: {},
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'INVALID_TIMETABLE_RESPONSE')
  } finally {
    globalThis.fetch = originalFetch
  }
})
