import 'dotenv/config';
import app from './app.js';
import { connectDB } from './configs/db.js';
import { closeRateLimitStore, connectRateLimitStore } from './services/rateLimiter.js';
import { scheduleAttendanceLocationRetention, validateAttendanceLocationConfiguration } from './services/attendanceLocation.js';
import { attachChatWebSocket } from './services/chatRealtime.js';
import { scheduleCalendarReminders } from './controllers/calendarController.js';

const PORT = Number(process.env.PORT) || 8000;

/** Validates required configuration, connects MongoDB, then starts the HTTP server. */
async function startServer() {
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    throw new Error('Set JWT_SECRET in server/.env to a random value of at least 32 characters.');
  }

  if (process.env.NODE_ENV === 'production' && (!process.env.ML_SERVICE_URL || !process.env.ML_SERVICE_API_KEY || process.env.ML_SERVICE_API_KEY.length < 32)) {
    throw new Error('Set ML_SERVICE_URL and a random ML_SERVICE_API_KEY of at least 32 characters in production.')
  }

  try { new Intl.DateTimeFormat('en-US', { timeZone: process.env.FORECAST_TIMEZONE || 'Asia/Kolkata' }) }
  catch { throw new Error('FORECAST_TIMEZONE must be a valid IANA timezone.') }
  const minimumSalesDays = Number(process.env.INVENTORY_FORECAST_MIN_SALES_DAYS || 5)
  if (!Number.isInteger(minimumSalesDays) || minimumSalesDays < 1 || minimumSalesDays > 90) {
    throw new Error('INVENTORY_FORECAST_MIN_SALES_DAYS must be a whole number from 1 to 90.')
  }

  validateAttendanceLocationConfiguration();
  await connectDB(process.env.MONGODB_URI || 'mongodb://localhost:27017/orbit-erp');
  console.log('MongoDB connected');
  await connectRateLimitStore();
  await scheduleAttendanceLocationRetention();
  await scheduleCalendarReminders();
  const server = app.listen(PORT, () => console.log(`Server listening at http://localhost:${PORT}`));
  attachChatWebSocket(server);

  // Stop accepting requests before closing shared connections on process shutdown.
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      server.close(async () => {
        await closeRateLimitStore();
        process.exit(0);
      });
    });
  }
}

startServer().catch((error) => {
  console.error('Server startup failed:', error.message);
  process.exitCode = 1;
});
