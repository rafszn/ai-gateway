import "reflect-metadata";
import logger from "./config.js";
import cluster from "node:cluster";
import { dbInit } from "./data/init.js";
import cfg from "./global/environment.config.js";
import { initCronJobs } from "./cron-jobs/index.js";
import { seedAdminAccess } from "./data/seed/admin.seed.js";
import { registerIoc } from "./core/ext/ioc-registration.js";
import { redisClient } from "./core/infrastructure/Redis/client.js";

const SHUTDOWN_GRACE_MS = 8_000;
const WORKER_RESTART_DELAY_MS = 1_000;

let shuttingDown = false;

function forkWorker(): void {
  if (!shuttingDown) {
    cluster.fork();
  }
}

async function startPrimary(): Promise<void> {
  await dbInit();
  await registerIoc();
  await seedAdminAccess();
  initCronJobs();

  for (let index = 0; index < cfg.GATEWAY_PROCESSES; index += 1) {
    forkWorker();
  }

  cluster.on("exit", (worker, code, signal) => {
    if (shuttingDown) {
      if (Object.keys(cluster.workers ?? {}).length === 0) {
        process.exit(0);
      }
      return;
    }

    logger.error(
      `[Cluster] Worker ${worker.process.pid} exited (code ${code}, signal ${signal}). Restarting.`,
    );
    setTimeout(forkWorker, WORKER_RESTART_DELAY_MS);
  });

  const stop = (signal: NodeJS.Signals) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info(`[Cluster] ${signal} received. Stopping workers.`);
    for (const worker of Object.values(cluster.workers ?? {})) {
      worker?.process.kill(signal);
    }
    setTimeout(() => process.exit(0), SHUTDOWN_GRACE_MS).unref();
  };

  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

/* Runs in each serving process. The singleton tasks run only in single-process mode */
async function startServer(runSingletonTasks: boolean): Promise<void> {
  await dbInit();
  await registerIoc();

  if (runSingletonTasks) {
    await seedAdminAccess();
  }

  await redisClient.connect();
  await redisClient.ping();

  const App = await import("./app.js");
  const app = new App.default();
  await app.initialize();

  if (runSingletonTasks) {
    initCronJobs();
  }

  const port = Number(cfg.PORT) || 8080;
  const server = app.app.listen(port, () => {
    logger.info(`Server running on port ${port} (process ${process.pid})`);
  });

  const stop = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), SHUTDOWN_GRACE_MS).unref();
  };

  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

async function main(): Promise<void> {
  if (cfg.GATEWAY_PROCESSES === 1) {
    await startServer(true);
    return;
  }

  if (cluster.isPrimary) {
    await startPrimary();
    return;
  }

  await startServer(false);
}

main().catch((error) => {
  logger.error("Startup failed", error);
  process.exit(1);
});
