import { mock } from "node:test";
import { expect } from "chai";
import { GetClient } from "@antelopejs/interface-redis";
import { Logging } from "@antelopejs/interface-core/logging";
import { addTask, disableListener, enableListener, setHandler } from "../index";

const RedisKey = "SchedulerUtil.Tasks";

type Redis = Awaited<ReturnType<typeof GetClient>>;

async function clearQueue() {
  await (await GetClient()).del(RedisKey);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Records every subscriber connection the scheduler opens while `body` runs. */
async function withSubscribers(body: (opened: Redis[]) => Promise<void>) {
  const client = await GetClient();
  const duplicate = client.duplicate.bind(client);
  const opened = new Array<Redis>();
  client.duplicate = (override) => {
    const subscriber = duplicate(override);
    opened.push(subscriber);
    return subscriber;
  };
  try {
    await body(opened);
  } finally {
    client.duplicate = duplicate;
  }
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

describe("Redis Scheduler - subscriber connection", () => {
  beforeEach(clearQueue);
  afterEach(clearQueue);

  it("should log the subscriber's errors", async () => {
    await withSubscribers(async (opened) => {
      await enableListener();
      const logged = mock.method(Logging, "Error", () => {});
      const failure = new Error("connect ECONNREFUSED 127.0.0.1:6379");
      try {
        expect(opened[0].listenerCount("error")).to.equal(1);
        opened[0].emit("error", failure);
        expect(
          logged.mock.calls.map((call) => call.arguments[0]),
        ).to.deep.equal([failure]);
      } finally {
        logged.mock.restore();
        await disableListener();
      }
    });
  });
});
