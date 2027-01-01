import { defineConfig } from "@antelopejs/interface-core/config";

export default defineConfig({
  name: "interface-redis-scheduler-test",
  cacheFolder: ".antelope/cache",
  modules: {
    redis: {
      source: {
        type: "package",
        package: "@antelopejs/redis",
        version: "1.3.0",
      },
      config: process.env.REDIS_URL
        ? { url: process.env.REDIS_URL }
        : { useMock: true },
    },
  },
  test: {
    folder: "dist/tests",
  },
});
