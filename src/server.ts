import { createApp } from "./app";
import { env } from "./lib/env";
import { prisma } from "./lib/prisma";

const app = createApp();
const server = app.listen(env.port, () => {
  console.log(`Inventory API listening on port ${env.port}`);
});

async function shutdown() {
  server.close();
  await prisma.$disconnect();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
