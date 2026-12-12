import { defineConfig } from "@trigger.dev/sdk";

export default defineConfig({
  // Project ref из cloud.trigger.dev → ваш проект → Project settings (вида proj_xxxx).
  project: "proj_ntguwgnhbiemrrsnoagh",
  dirs: ["./src/trigger"],
  maxDuration: 900, // секунд на один запуск
  retries: {
    enabledInDev: false,
    default: {
      maxAttempts: 3,
      factor: 2,
      minTimeoutInMs: 5_000,
      maxTimeoutInMs: 60_000,
    },
  },
});
