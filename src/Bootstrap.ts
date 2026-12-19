import "reflect-metadata";
import { dbInit } from "./data/init.js";
import cfg from "./global/environment.config.js";
import { initCronJobs } from "./cron-jobs/index.js";
import { seedAdminAccess } from "./data/seed/admin.seed.js";
import { registerIoc } from "./core/ext/ioc-registration.js";
import { redisClient } from "./core/infrastructure/Redis/client.js";

async function bootstrap() {
  await dbInit();
  await registerIoc();
  await seedAdminAccess();

  await redisClient.connect();
  await redisClient.ping();

  const App = await import("./app.js");
  const app = new App.default();
  app.initialize();

  const port = Number(cfg.PORT) || 8080;
  initCronJobs();
  app.listen(port);
}

bootstrap().catch((error) => {
  console.error("Startup failed:", error);
  process.exit(1);
});
