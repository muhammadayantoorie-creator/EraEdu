import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import pinoHttp from 'pino-http';
import { config } from './config/environment';
import { connectDatabase } from './config/database';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import { logger, serializeHttpRequest } from './config/logger';
import { allowedBrowserOrigins, requireTrustedBrowserOrigin } from './middleware/csrf';

// Import routes
import authRoutes from './routes/auth';
import courseRoutes from './routes/courses';
import quizRoutes from './routes/quizzes';
import analyticsRoutes from './routes/analytics';
import aiRoutes from './routes/ai';
import questionRoutes from './routes/questions';
import notificationRoutes from './routes/notifications';
import adminRoutes from './routes/admin';
import feedbackRoutes from './routes/feedback';
import organizationRoutes from './routes/organizations';
import safepayRoutes, { safepayWebhook } from './routes/safepay';

const app = express();

// Trust proxy (Vercel/Cloudflare) — required for correct req.ip in rate limiters
app.set('trust proxy', 1);

// Security headers — disable CSP since this is an API (frontend on separate origin)
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' },
}));

connectDatabase();

// Server-to-server Safepay callbacks are authenticated by their HMAC, not a
// browser Origin. Register the raw-body route before browser CORS/CSRF checks.
app.post('/api/safepay/webhook', express.raw({ type: 'application/json', limit: '1mb' }), safepayWebhook);

// ---------------------------------------------------------------------------
// CORS — strict exact-match only (no startsWith to prevent subdomain spoofing)
// ---------------------------------------------------------------------------
app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (allowedBrowserOrigins.has(origin)) {
      return callback(null, true);
    }
    return callback(new Error('Not allowed by CORS'), false);
  },
  credentials: true,
  exposedHeaders: ['Content-Disposition', 'X-Export-Row-Count', 'X-Export-Title', 'X-Export-Course-Title'],
}));
app.use(cookieParser());

// ---------------------------------------------------------------------------
// Body parsing
// ---------------------------------------------------------------------------
// 10mb is wide enough for face encodings + base64 profile pictures used during
// registration. Tighten if those flows move to multipart uploads.
app.use(requireTrustedBrowserOrigin);
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// ---------------------------------------------------------------------------
// Logging — redact tokens from URLs in production
// ---------------------------------------------------------------------------
app.use(pinoHttp({
  logger,
  genReqId: () => crypto.randomUUID(),
  serializers: { req: serializeHttpRequest },
}));

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------
const authLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: { message: 'Too many login attempts. Please try again in 15 minutes.' } },
});

const faceVerifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: { message: 'Too many face verification attempts. Please try again in 15 minutes.' } },
});

const passwordResetLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: { message: 'Too many password reset requests. Please try again in an hour.' } },
});

const registrationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: { message: 'Too many registration attempts. Please try again later.' } },
});

const aiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: { message: 'Too many AI requests. Please slow down.' } },
});

const violationLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req as any).user?._id || req.ip || 'unknown',
  message: { success: false, error: { message: 'Violation report rate limit exceeded.' } },
});

// Apply targeted rate limits before routes
app.use('/api/auth/login', authLoginLimiter);
app.use('/api/auth/register', registrationLimiter);
app.use('/api/auth/validate-picture', registrationLimiter);
app.use('/api/auth/verify-face-login', faceVerifyLimiter);
app.use('/api/auth/forgot-password', passwordResetLimiter);
app.use('/api/auth/reset-password', passwordResetLimiter);
app.use('/api/ai', aiLimiter);
app.use('/api/quizzes/attempts', violationLimiter);

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
app.use('/api/auth', authRoutes);
app.use('/api/courses', courseRoutes);
app.use('/api/quizzes', quizRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/questions', questionRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/feedback', feedbackRoutes);
app.use('/api/organizations', organizationRoutes);
app.use('/api/safepay', safepayRoutes);

// ---------------------------------------------------------------------------
// Health check — verifies DB reachability
// ---------------------------------------------------------------------------
app.get('/health', async (_req, res) => {
  const checks: Record<string, string> = {};

  try {
    const { supabase } = await import('./config/supabase');
    const { error } = await supabase.from('users').select('id').limit(1);
    checks.database = error ? 'degraded' : 'ok';
  } catch {
    checks.database = 'degraded';
  }

  // Gemini is an optional enhancement. Its absence must never report the API
  // as down or prevent core sign-in, quiz, and database functionality.
  checks.ai = config.geminiApiKey ? 'ok' : 'not_configured';

  const databaseOk = checks.database === 'ok';
  res.status(databaseOk ? 200 : 503).json({
    status: databaseOk ? 'ok' : 'degraded',
    checks,
    timestamp: new Date().toISOString(),
  });
});

app.get('/', (_req, res) => {
  res.status(200).json({
    message: 'EraEdu API is running',
    environment: config.nodeEnv,
    version: '1.0.0',
  });
});

// ---------------------------------------------------------------------------
// Error handling
// ---------------------------------------------------------------------------
app.use(notFoundHandler);
app.use(errorHandler);

// ---------------------------------------------------------------------------
// Server startup (skipped in Vercel serverless)
// ---------------------------------------------------------------------------
if (process.env.VERCEL !== '1' && config.nodeEnv !== 'test') {
  const PORT = config.port;
  const server = app.listen(Number(PORT), '0.0.0.0', () => {
    logger.info({ port: PORT, environment: config.nodeEnv }, 'Server started');
  });

  server.on('error', (error) => {
    logger.fatal(error, 'Server failed to start');
    process.exit(1);
  });
}

process.on('unhandledRejection', (err: Error) => {
  logger.fatal({ err }, 'Unhandled rejection');
  if (process.env.VERCEL !== '1') process.exit(1);
});

export default app;
