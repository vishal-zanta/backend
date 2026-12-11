import cors from "cors";

import moment from "moment";
import express from "express";
import http from "http";
import connectDB from "./db/mongo.js";
import mongoose from "mongoose";
import { initRedis, isRedisAvailable } from "./libs/redis.lib.js";
import config from "./config/index.js";
import { initSocket } from "./config/socket.js";
import apiLogger from "./middlewares/logger.js";
import type { Request, Response, NextFunction } from "express";
import { handleErrorResponse } from "./middlewares/errorHandler.js";


// Routes
import indexRoutes from "./modules/main/index.routes.js";
// import { globalLimiter } from "./middlewares/rateLimiter.js";

// Audit Trail
import { auditTrailMiddleware } from "./middlewares/auditTrail.middleware.js";
import { initAuditWorker } from "./modules/audit/audit.worker.js";
import { initSmsWorkers } from "./modules/sms/sms.worker.js";
import { initTelephonyWorker } from "./modules/avaya/telephony.worker.js";
import { startTelephonyIngestion } from "./modules/avaya/telephony.ingest.js";
import { initPomWorker } from "./modules/pom/pom.worker.js";

// Cronjobs
import { initCronJobs } from "./cronjobs/escalation.cron.js";

const app = express();
const port = config.port;

// Trust the reverse proxy (required for express-rate-limit when behind Nginx, AWS, Cloudflare, etc.)
app.set("trust proxy", 1);

app.use(cors({
    origin: "*",
  }));
app.use(express.json({
  verify: (req: any, _res, buf) => {
    req.rawBody = buf.toString();
  },
}));
app.use(express.urlencoded({ extended: true }));
app.use(express.static("public"));
app.use(apiLogger);

// Connect to MongoDB
connectDB();

// Initialize Redis
initRedis();

// Initialize Audit Queue Worker
initAuditWorker();

// Initialize BullMQ SMS Workers (OTP, Internal Officer, Citizen)
initSmsWorkers();

// Initialize BullMQ Telephony Worker & Redis Queue Ingest
initTelephonyWorker();
startTelephonyIngestion();

// Initialize BullMQ POM Webhook Worker
initPomWorker();

// Initialize Cron Jobs
initCronJobs();

// Global Rate Limiter
// app.use(globalLimiter);

// Global Government API Audit Trail Middleware (captures 100% of API requests)
app.use(auditTrailMiddleware);

// Global Telephony Webhook at Root (PBX can post to /webhook or /api/v1/telephony/webhook)
import { AvayaController } from "./modules/avaya/avaya.controller.js";
app.post("/webhook", AvayaController.handleWebhook);

// Routes
app.use("/api/v1", indexRoutes);

/**
 * Public health check endpoint
 * @route GET /health
 */
app.get("/health", (_req: Request, res: Response) => {
  const isDbConnected = mongoose.connection.readyState === 1;
  const isRedisConnected = isRedisAvailable();
  const isHealthy = isDbConnected;

  res.status(isHealthy ? 200 : 503).json({
    status: isHealthy ? 200 : 503,
    success: isHealthy,
    message: isHealthy ? "Server is healthy" : "Server is unhealthy",
    data: {
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
      services: {
        database: isDbConnected ? "connected" : "disconnected",
        redis: isRedisConnected ? "connected" : "disconnected",
      },
    },
  });
});

/**
 * Root endpoint to verify server is running
 * @route GET /
 * @returns JSON with server status
 */
app.get("/", (req: Request, res: Response) => {
  const currentTime = moment().format("hh:mm A Do MMMM YYYY");
  res.status(200).json({
    status: 200,
    success: true,
    message: "Server is working!",
    data: {
      time: currentTime,
    },
  });
});


/**
 * Handle 404 Not Found
 */

app.use((req: Request, res: Response) => {
  res.status(404).json({
    status: 404,
    success: false,
    message: `Route ${req.originalUrl} not found`,
  });
});

/**
 * Handle 500 Internal Server Error
 */
app.use((err: Error, req: Request, res: Response, next: NextFunction) => {
  handleErrorResponse(res, err, req);
});

const server = http.createServer(app);

// Initialize Socket.io
initSocket(server);

server.listen(port, () => {
  console.log(`Server is running at http://localhost:${port}`);
});
