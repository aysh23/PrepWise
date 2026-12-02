import { z, ZodError } from 'zod'
import { env } from '../config/env.js'
import { AppError } from '../utils/errors.js'
import { studyPlanSchema } from '../validators/studyPlanSchema.js'
import { generateStructuredResponse, getGroqStatus } from './groqService.js'
import { validateTimetable } from './timetableValidator.js'
import { studyAnalysisPrompt, studyAnalysisJsonSchema } from '../prompts/studyAnalysisPrompt.js'
import { timetableGenerationPrompt, timetableJsonSchema } from '../prompts/timetableGenerationPrompt.js'

const topicAnalysisSchema = z.object({
  topic: z.string().min(1),
  priority: z.enum(['Low', 'Medium', 'High', 'Critical']),
  recommendedMinutes: z.number().int().nonnegative(),
  reason: z.string().min(1),
})

const subjectAnalysisSchema = z.object({
  subject: z.string().min(1),
  subjectPriority: z.enum(['Low', 'Medium', 'High', 'Critical']),
  urgency: z.enum(['Low', 'Medium', 'High', 'Critical']),
  recommendedMinutesPerDay: z.number().int().min(0).max(960),
  topics: z.array(topicAnalysisSchema),
})

const analysisOutputSchema = z.object({
  subjects: z.array(subjectAnalysisSchema),
  revisionRequirements: z.array(z.object({
    subject: z.string().min(1),
    frequency: z.string().min(1),
    recommendedActivities: z.array(z.string().min(1)),
  })),
  reasoning: z.string().min(1),
}).strict()

const timetableOutputSchema = z.object({
  timetable: z.array(z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    startTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    endTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    subject: z.string().min(1),
    topic: z.string().min(1),
    activityType: z.enum(['Learning', 'Revision', 'Practice', 'Mock Test']),
    duration: z.number().int().positive(),
  })),
}).strict()

function validateAnalysisOutput(analysis, studentInput) {
  const parsed = analysisOutputSchema.parse(analysis)
  const suppliedSubjects = new Map(
    studentInput.subjects.map((subject) => [subject.name.trim().toLowerCase(), new Set(subject.topics.map((topic) => topic.trim().toLowerCase()))]),
  )

  if (parsed.subjects.length !== suppliedSubjects.size) {
    throw new AppError(
      502,
      'AI analysis omitted or duplicated supplied subjects.',
      'AI_INVALID_ANALYSIS',
    )
  }

  const analyzedSubjects = new Set()
  parsed.subjects.forEach((subject) => {
    const subjectName = subject.subject.trim().toLowerCase()
    if (!suppliedSubjects.has(subjectName)) {
      throw new AppError(502, 'AI analysis introduced an unknown subject.', 'AI_INVALID_ANALYSIS')
    }
    if (analyzedSubjects.has(subjectName)) {
      throw new AppError(502, 'AI analysis duplicated a supplied subject.', 'AI_INVALID_ANALYSIS')
    }
    analyzedSubjects.add(subjectName)
    const topics = suppliedSubjects.get(subjectName)
    if (subject.topics.length !== topics.size) {
      throw new AppError(502, 'AI analysis omitted or duplicated supplied topics.', 'AI_INVALID_ANALYSIS')
    }
    const analyzedTopics = new Set()
    subject.topics.forEach((topic) => {
      const topicName = topic.topic.trim().toLowerCase()
      if (!topics.has(topicName)) {
        throw new AppError(502, 'AI analysis introduced an unknown topic.', 'AI_INVALID_ANALYSIS')
      }
      if (analyzedTopics.has(topicName)) {
        throw new AppError(502, 'AI analysis duplicated a supplied topic.', 'AI_INVALID_ANALYSIS')
      }
      analyzedTopics.add(topicName)
    })
  })

  for (const subjectName of suppliedSubjects.keys()) {
    if (!analyzedSubjects.has(subjectName)) {
      throw new AppError(502, 'AI analysis omitted a supplied subject.', 'AI_INVALID_ANALYSIS')
    }
  }

  const analyzedRevisionSubjects = new Set()
  parsed.revisionRequirements.forEach((requirement) => {
    const subjectName = requirement.subject.trim().toLowerCase()
    if (!suppliedSubjects.has(subjectName)) {
      throw new AppError(502, 'AI analysis added an unknown revision subject.', 'AI_INVALID_ANALYSIS')
    }
    if (analyzedRevisionSubjects.has(subjectName)) {
      throw new AppError(502, 'AI analysis duplicated a revision subject.', 'AI_INVALID_ANALYSIS')
    }
    analyzedRevisionSubjects.add(subjectName)
  })

  return parsed
}

function buildRefinementPrompt(validation) {
  return `${timetableGenerationPrompt}

Refinement required: the previous timetable failed programmatic validation.
Correct every listed error and coverage gap and preserve all hard constraints.
Validation errors and coverage gaps:
${JSON.stringify(validation.errors)}
Validation warnings:
${JSON.stringify(validation.warnings)}

Do not return an explanation instead of the JSON timetable.`
}

function buildProviderRetryPrompt() {
  return `${timetableGenerationPrompt}

The previous request was rejected by the provider's strict JSON validator before a timetable was returned.
Retry with a compact, minimal timetable JSON object. Include only the required fields for each session.
Do not add optional fields, commentary, Markdown, or extra properties.
Keep the schedule concise while satisfying the supplied subjects, topics, dates, availability, and break constraints.
Return the JSON object immediately.`
}

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

function timeToMinutes(value) {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):([0-5]\d)$/.test(value)) return null
  const [hours, minutes] = value.split(':').map(Number)
  return (hours * 60) + minutes
}

function shiftDate(date, offset) {
  const shifted = new Date(`${date}T00:00:00Z`)
  if (Number.isNaN(shifted.getTime()) || shifted.toISOString().slice(0, 10) !== date) return null
  shifted.setUTCDate(shifted.getUTCDate() + offset)
  const result = shifted.toISOString().slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(result) ? result : null
}

function isUnavailableDate(date, unavailableDays) {
  const value = new Date(`${date}T00:00:00Z`)
  if (Number.isNaN(value.getTime()) || value.toISOString().slice(0, 10) !== date) return false
  return unavailableDays.has(WEEKDAY_NAMES[value.getUTCDay()])
}

function getSubjectDeadline(subjectName, studentInput) {
  const matchingExams = studentInput.exams.filter((exam) => {
    const examSubject = exam.subjectId
      ? studentInput.subjects.find((subject) => subject.id === exam.subjectId)?.name
      : exam.subject
    return examSubject?.trim().toLowerCase() === subjectName.trim().toLowerCase()
  })
  const examDates = (matchingExams.length ? matchingExams : studentInput.exams)
    .map((exam) => exam.date)
    .sort()
  return examDates.at(-1)
}

function findAvailableStart(daySessions, availability, duration) {
  const windowStart = timeToMinutes(availability.startTime)
  if (windowStart === null || !Number.isInteger(duration) || duration <= 0) return null

  const windowEnd = Math.min(windowStart + availability.hours * 60, 1439)
  const existingSessions = daySessions
    .map((session) => ({
      start: timeToMinutes(session.startTime),
      end: timeToMinutes(session.endTime),
    }))
    .filter((session) => session.start !== null && session.end !== null && session.end > session.start)
    .sort((left, right) => left.start - right.start)
  const existingMinutes = existingSessions.reduce(
    (total, session) => total + session.end - session.start,
    0,
  )

  if (existingMinutes + duration > availability.hours * 60) return null

  let candidate = windowStart
  for (const session of existingSessions) {
    if (candidate + duration + availability.breakDuration <= session.start) return candidate
    candidate = Math.max(candidate, session.end + availability.breakDuration)
  }

  return candidate + duration <= windowEnd ? candidate : null
}

function* getCandidateDates(sessionDate, planningDate, deadline) {
  let forward = sessionDate < planningDate ? planningDate : shiftDate(sessionDate, 1)
  let backward = shiftDate(sessionDate, -1)

  while ((forward && forward <= deadline) || (backward && backward >= planningDate)) {
    if (forward && forward <= deadline) {
      yield forward
      forward = shiftDate(forward, 1)
    }
    if (backward && backward >= planningDate) {
      if (backward <= deadline) yield backward
      backward = shiftDate(backward, -1)
    }
  }
}

function moveUnavailableDaySessions(timetable, studentInput, planningDate) {
  const unavailableDays = new Set(studentInput.availability.unavailableDays)
  if (unavailableDays.size === 0) return timetable

  const pending = []
  const placed = []
  timetable.forEach((session) => {
    if (isUnavailableDate(session.date, unavailableDays)) pending.push(session)
    else placed.push(session)
  })
  pending.sort((left, right) =>
    left.date.localeCompare(right.date) || left.startTime.localeCompare(right.startTime),
  )

  for (const session of pending) {
    const deadline = getSubjectDeadline(session.subject, studentInput)
    let replacement
    for (const date of deadline ? getCandidateDates(session.date, planningDate, deadline) : []) {
      if (isUnavailableDate(date, unavailableDays)) continue
      const daySessions = placed.filter((item) => item.date === date)
      const start = findAvailableStart(daySessions, studentInput.availability, session.duration)
      if (start === null) continue

      const end = start + session.duration
      replacement = {
        ...session,
        date,
        startTime: `${String(Math.floor(start / 60)).padStart(2, '0')}:${String(start % 60).padStart(2, '0')}`,
        endTime: `${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`,
      }
      break
    }

    placed.push(replacement || session)
  }

  return placed
}

export async function generateStudyPlan(input, dependencies = {}) {
  let studentInput
  try {
    studentInput = studyPlanSchema.parse(input)
  } catch (error) {
    if (error instanceof ZodError) {
      throw new AppError(400, 'Invalid study plan input', 'VALIDATION_ERROR', error.issues)
    }
    throw error
  }

  const groqStatus = dependencies.getGroqStatus || getGroqStatus
  const structuredResponse = dependencies.generateStructuredResponse || generateStructuredResponse
  const planningDate = dependencies.planningDate || new Date().toISOString().slice(0, 10)
  const groq = groqStatus()
  if (!groq.configured) {
    throw new AppError(
      501,
      'AI timetable generation is not configured. No study timetable was generated.',
      'AI_GENERATION_NOT_CONFIGURED',
      { configured: false, model: groq.model },
    )
  }

  // Stage 1: analyze priorities without creating sessions.
  const rawAnalysis = await structuredResponse({
    prompt: studyAnalysisPrompt,
    input: {
      subjects: studentInput.subjects,
      exams: studentInput.exams,
      availability: studentInput.availability,
      preferences: studentInput.preferences || {},
      currentDate: planningDate,
    },
    schemaName: 'prepwise_study_analysis',
    stage: 'P1-analysis',
    schema: studyAnalysisJsonSchema,
  })

  let analysis
  try {
    analysis = validateAnalysisOutput(rawAnalysis, studentInput)
  } catch (error) {
    if (error instanceof ZodError) {
      throw new AppError(502, 'The AI analysis output failed schema validation.', 'AI_INVALID_ANALYSIS')
    }
    throw error
  }

  const maxAttempts = Math.min(dependencies.refinementLimit ?? env.STUDY_PLAN_REFINEMENT_LIMIT, 1)
  let timetable
  let validation
  let refinementAttempts = 0

  // Stage 2: generate a timetable, then independently validate every hard constraint.
  for (let attempt = 0; attempt <= maxAttempts; attempt += 1) {
    let rawTimetable
    try {
      rawTimetable = await structuredResponse({
        prompt: attempt === 0
          ? timetableGenerationPrompt
          : validation?.providerRejected
            ? buildProviderRetryPrompt()
            : buildRefinementPrompt(validation),
        input: {
          studentInput,
          analysis,
          previousValidation: attempt === 0 ? null : validation,
          currentDate: planningDate,
        },
        schemaName: 'prepwise_timetable',
        stage: attempt === 0 ? 'P2-timetable' : 'P3-refinement',
        schema: timetableJsonSchema,
      })
    } catch (error) {
      const isGroqJsonValidationFailure = error?.code === 'AI_REQUEST_REJECTED'
        && error?.details?.providerCode === 'json_validate_failed'

      // Groq can reject a structured response before returning any generated JSON.
      // Give the bounded P3 recovery attempt a concise retry prompt; do not bypass
      // Zod or the independent timetable validator.
      if (isGroqJsonValidationFailure && attempt < maxAttempts) {
        validation = {
          valid: false,
          providerRejected: true,
          errors: ['Groq rejected the previous timetable response during strict JSON validation'],
          warnings: [],
        }
        refinementAttempts = attempt + 1
        continue
      }
      throw error
    }

    let parsedTimetable
    try {
      parsedTimetable = timetableOutputSchema.parse(rawTimetable)
    } catch (error) {
      if (error instanceof ZodError) {
        const schemaErrors = error.issues.slice(0, 5).map((issue) => {
          const path = issue.path.length ? issue.path.join('.') : 'root'
          return `${path}: ${issue.message}`
        })
        if (error.issues.length > schemaErrors.length) {
          schemaErrors.push(`${error.issues.length - schemaErrors.length} additional schema issue(s)`)
        }
        validation = {
          valid: false,
          errors: schemaErrors.length ? schemaErrors : ['AI timetable output failed schema validation'],
          warnings: [],
        }
        refinementAttempts = attempt
        continue
      }
      throw error
    }

    timetable = moveUnavailableDaySessions(
      parsedTimetable.timetable,
      studentInput,
      planningDate,
    )
    validation = validateTimetable(timetable, studentInput, {
      planningDate,
      requiredTopicCoverage: env.TOPIC_COVERAGE_REQUIRED,
    })
    refinementAttempts = attempt
    if (validation.valid) break
  }

  if (!validation?.valid) {
    throw new AppError(
      422,
      'The study timetable could not be validated successfully. No timetable was returned.',
      'TIMETABLE_VALIDATION_FAILED',
      {
        validation,
        refinementAttempts,
      },
    )
  }

  return {
    analysis,
    timetable,
    validation,
    generation: {
      model: groq.model,
      refinementAttempts,
    },
  }
}
