import { mock } from "node:test";
import { expect } from "chai";
import { GetClient } from "@antelopejs/interface-redis";
import { Logging } from "@antelopejs/interface-core/logging";
import { addTask, setHandler } from "../index";

const RedisKey = "SchedulerUtil.Tasks";

async function clearQueue() {
  await (await GetClient()).del(RedisKey);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("Redis Scheduler - Redis failures", () => {
  beforeEach(clearQueue);
  afterEach(async () => {
    mock.restoreAll();
    await clearQueue();
  });

  it("should log, not leave unhandled, a publish that rejects", async () => {
    setHandler("test-publish-failure", () => {});
    const client = await GetClient();
    const failure = new Error("Connection is closed.");
    mock.method(client, "publish", () => Promise.reject(failure));
    const logged = mock.method(Logging, "Error", () => {});

    await addTask("test-publish-failure", Date.now() + 60000, "kept");
    await delay(20);

    expect(logged.mock.calls.map((call) => call.arguments[0])).to.deep.equal([
      failure,
    ]);
  });
});
