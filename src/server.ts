import { createApp } from "./app";
import { env } from "./lib/env";
import { prisma } from "./lib/prisma";
import { startWebhookWorker } from "./services/webhooks";

const app = createApp();
const server = app.listen(env.port, () => {
  console.log(`Inventory API listening on port ${env.port}`);
});
startWebhookWorker();

async function shutdown() {
  server.close();
  await prisma.$disconnect();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
