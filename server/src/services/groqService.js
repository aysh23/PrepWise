import OpenAI from 'openai'
import { env } from '../config/env.js'
import { AppError } from '../utils/errors.js'

// The OpenAI SDK is used only as an HTTP-compatible client for Groq's API.
let client

export function mapGroqError(error, context = {}) {
  const status = error?.status ?? error?.statusCode
  // The OpenAI SDK may expose Groq's response body at different levels depending
  // on the SDK/error version. Inspect the shape without logging request data.
  const responseBody = error?.error ?? error?.response?.data ?? error?.cause?.error ?? {}
  const providerError = responseBody?.error ?? responseBody
  const providerCode = error?.code ?? providerError?.code
  const providerMessage = providerError?.message ?? error?.message
  const failedGeneration = providerError?.failed_generation
    ?? responseBody?.failed_generation
    ?? error?.failed_generation
  const failedGenerationText = typeof failedGeneration === 'string'
    ? failedGeneration
    : failedGeneration == null ? undefined : JSON.stringify(failedGeneration)

  if (status === 402) {
    return new AppError(
      402,
      'Groq rejected the request because this account or project requires billing or has no available usage allowance.',
      'AI_INSUFFICIENT_QUOTA',
      providerCode ? { providerCode } : undefined,
    )
  }
  if (status === 429) {
    return new AppError(
      429,
      'Groq free-tier usage limit reached. Wait for the limit to reset or review your Groq usage limits.',
      'AI_RATE_LIMIT',
      providerCode ? { providerCode } : undefined,
    )
  }
  if (status === 401 || status === 403) {
    return new AppError(
      502,
      'Groq rejected the configured API key. Check GROQ_API_KEY in server/.env.',
      'AI_AUTHENTICATION_ERROR',
      providerCode ? { providerCode } : undefined,
    )
  }
  if (status === 404) {
    return new AppError(
      502,
      'The configured Groq model is unavailable. Check GROQ_MODEL.',
      'AI_MODEL_UNAVAILABLE',
      providerCode ? { providerCode } : undefined,
    )
  }
  if (status === 400) {
    console.error('Groq rejected structured generation:', {
      model: env.GROQ_MODEL,
      stage: context.stage ?? 'unknown',
      schemaName: context.schemaName ?? 'unknown',
      status,
      errorName: error?.name,
      providerCode,
      message: providerMessage,
      errorObjectKeys: error && typeof error === 'object' ? Object.keys(error) : [],
      responseBodyKeys: responseBody && typeof responseBody === 'object' ? Object.keys(responseBody) : [],
      providerErrorKeys: providerError && typeof providerError === 'object' ? Object.keys(providerError) : [],
      failedGenerationType: failedGeneration === null ? 'null' : typeof failedGeneration,
      failedGenerationLength: failedGenerationText?.length,
      // Enable only for synthetic test inputs; this may contain generated content.
      failedGenerationPreview: process.env.GROQ_DEBUG_FAILED_GENERATION === 'true'
        && failedGenerationText
        ? failedGenerationText.slice(0, 1200)
        : undefined,
    })
    return new AppError(
      502,
      'Groq rejected the generation request. Check the model and structured-output schema in the backend terminal.',
      'AI_REQUEST_REJECTED',
      providerCode ? { providerCode } : undefined,
    )
  }
  if (status >= 500) {
    return new AppError(
      502,
      'Groq is temporarily unavailable. Please try again.',
      'AI_PROVIDER_UNAVAILABLE',
      providerCode ? { providerCode } : undefined,
    )
  }

  console.error('Groq API request failed:', {
    status,
    code: providerCode,
    message: providerMessage,
  })
  return new AppError(
    502,
    'The Groq API request failed. Check the backend terminal for provider details.',
    'AI_REQUEST_FAILED',
    providerCode ? { providerCode } : undefined,
  )
}
// Groq strict Structured Outputs supports a subset of JSON Schema.
// Keep shape constraints in the provider schema; Zod performs detailed validation.
function toGroqStrictSchema(schema) {
  if (Array.isArray(schema)) return schema.map(toGroqStrictSchema)
  if (!schema || typeof schema !== 'object') return schema

  const result = {}
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'properties') {
      result.properties = Object.fromEntries(
        Object.entries(value).map(([propertyName, propertySchema]) => [
          propertyName,
          toGroqStrictSchema(propertySchema),
        ]),
      )
    } else if (key === 'items') {
      result.items = toGroqStrictSchema(value)
    } else if (
      key === 'type'
      || key === 'required'
      || key === 'enum'
      || key === 'additionalProperties'
    ) {
      result[key] = value
    }
    // Unsupported constraints such as pattern/minimum/maximum stay in Zod validation.
  }
  return result
}

export function getGroqStatus() {
  return {
    configured: Boolean(env.GROQ_API_KEY),
    model: env.GROQ_MODEL,
  }
}

function getGroqClient() {
  if (!env.GROQ_API_KEY) return null

  client ??= new OpenAI({
    apiKey: env.GROQ_API_KEY,
    baseURL: 'https://api.groq.com/openai/v1',
    timeout: 25000,
  })

  return client
}

export async function generateStructuredResponse({ prompt, input, schemaName, schema, stage = 'unknown' }) {
  const groqClient = getGroqClient()
  if (!groqClient) {
    throw new AppError(
      501,
      'AI timetable generation is not configured. Add GROQ_API_KEY to server/.env. No study timetable was generated.',
      'AI_GENERATION_NOT_CONFIGURED',
      { configured: false, model: env.GROQ_MODEL },
    )
  }

  const messages = [
    {
      role: 'system',
      content: `${prompt}\n\nReturn only a JSON object matching the supplied schema. Do not include Markdown fences or commentary.`,
    },
    {
      role: 'user',
      content: JSON.stringify(input),
    },
  ]

  const requestOptions = {
    model: env.GROQ_MODEL,
    messages,
    temperature: 0.2,
  }

  try {
    let response
    let outputMode

    // Groq repeatedly rejects strict constrained decoding for the timetable schema.
    // Use JSON mode directly for that stage instead of paying for a failed call
    // followed by a second fallback call. Zod and timetable validation still gate success.
    if (schemaName === 'prepwise_timetable') {
      outputMode = 'json-object'
      response = await groqClient.chat.completions.create({
        ...requestOptions,
        messages: [
          ...messages,
          {
            role: 'system',
            content: 'Return exactly one JSON object shaped as {"timetable":[{"date":"YYYY-MM-DD","startTime":"HH:MM","endTime":"HH:MM","subject":"...","topic":"...","activityType":"Learning","duration":50}]}. Each session must contain exactly these seven fields: date, startTime, endTime, subject, topic, activityType, duration. Use only Learning, Revision, Practice, or Mock Test for activityType. Dates must use YYYY-MM-DD, times must use 24-hour HH:MM, and duration must be an integer equal to the time difference in minutes. Do not include extra fields, Markdown, or commentary. Schedule each supplied topic once where feasible and avoid unnecessary duplicate sessions.',
          },
        ],
        response_format: { type: 'json_object' },
      })
    } else {
      outputMode = 'strict-json-schema'
      response = await groqClient.chat.completions.create({
        ...requestOptions,
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: schemaName,
            strict: true,
            schema: toGroqStrictSchema(schema),
          },
        },
      })
    }

    console.info('Groq structured generation completed:', {
      model: env.GROQ_MODEL,
      stage,
      schemaName,
      outputMode,
      completionTokens: response.usage?.completion_tokens,
    })

    const responseText = response.choices?.[0]?.message?.content
    if (!responseText) {
      throw new AppError(
        502,
        'Groq returned no structured output.',
        'AI_EMPTY_RESPONSE',
      )
    }

    try {
      return JSON.parse(responseText)
    } catch {
      throw new AppError(
        502,
        'Groq returned invalid JSON.',
        'AI_INVALID_JSON',
      )
    }
  } catch (error) {
    if (error instanceof AppError) throw error
    throw mapGroqError(error, { stage, schemaName })
  }
}
