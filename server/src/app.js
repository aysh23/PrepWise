import express from 'express'
import cors from 'cors'
import { env } from './config/env.js'
import { studyPlanRouter } from './routes/studyPlanRoutes.js'
import { errorHandler, notFoundHandler } from './utils/errors.js'

export function createApp() {
  const app = express()

  const allowedPreviewOrigin = (origin) => {
    if (!origin) return true
    try {
      const url = new URL(origin)
      return url.protocol === 'https:'
        && url.hostname.startsWith('prepwise-')
        && url.hostname.endsWith('-aysh23s-projects.vercel.app')
    } catch {
      return false
    }
  }

  app.use(cors({
    origin: (origin, callback) => {
      if (!origin || origin === env.CLIENT_ORIGIN || allowedPreviewOrigin(origin)) {
        callback(null, true)
        return
      }
      callback(new Error('Origin not allowed by PrepWise API CORS policy'))
    },
    methods: ['GET', 'POST', 'OPTIONS'],
  }))
  app.use(express.json({ limit: '1mb' }))

  app.get('/api/health', (req, res) => {
    res.status(200).json({
      success: true,
      message: 'PrepWise API is running',
    })
  })

  app.use('/api/study-plans', studyPlanRouter)

  app.use(notFoundHandler)
  app.use(errorHandler)

  return app
}

// Vercel's Express runtime expects the app entry point to provide a default export.
const app = createApp()
export default app
