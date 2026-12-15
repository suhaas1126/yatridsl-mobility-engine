import { createMobilityServer } from "./infra/httpServer.ts";
import { MobilityRepository } from "./infra/repository.ts";

const port = Number.parseInt(process.env["PORT"] ?? "8080", 10);
const repo = new MobilityRepository(":memory:");
repo.seedSampleFleet("bengaluru");

const server = createMobilityServer(repo);
server.listen(port, "127.0.0.1", () => {
  console.log(`[yatridsl-mobility-engine] listening on http://127.0.0.1:${port}`);
});
