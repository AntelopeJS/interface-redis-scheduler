import { mock } from "node:test";
import { expect } from "chai";
import { GetClient } from "@antelopejs/interface-redis";
import {
  addTask,
  disableListener,
  enableListener,
  removeTask,
  runTasks,
  setHandler,
  updateTimer,
} from "../index";

const RedisKey = "SchedulerUtil.Tasks";

async function cleanupRedis() {
  const client = await GetClient();
  await client.del(RedisKey);
}

describe("Redis Scheduler - setHandler", () => {
  it("should register a handler", async () => {
    let called = false;
    setHandler("test-register", () => {
      called = true;
    });
    expect(called).to.equal(false);
  });
  it("should reject handler names containing :", async () => {
    expect(() => setHandler("invalid:name", () => {})).to.throw(
      "may not contain",
    );
  });
});

describe("Redis Scheduler - addTask", () => {
  it("should add a task to the sorted set", async () => {
    await cleanupRedis();
    setHandler("test-add", () => {});

    const dueTime = Date.now() + 60000;
    await addTask("test-add", dueTime, "task-data");

    const client = await GetClient();
    const members = await client.zrange(RedisKey, 0, -1);
    expect(members).to.include("test-add:task-data");

    await cleanupRedis();
  });
  it("should publish an update only when the task becomes the first in the queue", async () => {
    await cleanupRedis();
    setHandler("test-publish", () => {});
    const subscriber = (await GetClient()).duplicate({ lazyConnect: true });
    await subscriber.connect();
    await subscriber.subscribe("SchedulerUtil");
    const messages = new Array<string>();
    subscriber.on("message", (_channel: string, message: string) => {
      messages.push(message);
    });

    try {
      await addTask("test-publish", Date.now() + 60000, "first");
      await addTask("test-publish", Date.now() + 120000, "later");
      await addTask("test-publish", Date.now() + 30000, "earlier");
      await delay(50);
      expect(messages).to.deep.equal(["update", "update"]);
    } finally {
      await subscriber.quit();
    }

    await cleanupRedis();
  });
  it("should publish an update for a later task while the first task is overdue", async () => {
    await cleanupRedis();
    const executed = new Promise<string>((resolve) => {
      setHandler("test-overdue", resolve);
    });
    await enableListener();
    await delay(20);

    try {
      const client = await GetClient();
      await client.zadd(RedisKey, Date.now() - 1000, "test-overdue:stalled");
      await addTask("test-overdue", Date.now() + 60000, "later");
      expect(await executed).to.equal("stalled");
    } finally {
      await disableListener();
    }

    await cleanupRedis();
  });
  it("should throw for unknown handler", async () => {
    expect(
      await rejectionMessage(
        addTask("nonexistent-handler", Date.now(), "data"),
      ),
    ).to.include("Unknown SchedulerUtil handler");
  });
});

describe("Redis Scheduler - removeTask", () => {
  it("should remove a task from the sorted set", async () => {
    await cleanupRedis();
    setHandler("test-remove", () => {});

    const client = await GetClient();
    await client.zadd(RedisKey, Date.now() + 60000, "test-remove:remove-data");

    await removeTask("test-remove", "remove-data");

    const members = await client.zrange(RedisKey, 0, -1);
    expect(members).to.not.include("test-remove:remove-data");

    await cleanupRedis();
  });
  it("should throw for unknown handler", async () => {
    expect(
      await rejectionMessage(removeTask("nonexistent-handler", "data")),
    ).to.include("Unknown SchedulerUtil handler");
  });
});

describe("Redis Scheduler - enableListener / disableListener", () => {
  it("should enable and disable the listener", async () => {
    await cleanupRedis();
    const executed = new Promise<string>((resolve) => {
      setHandler("test-listener", resolve);
    });

    await enableListener();
    await delay(20);
    try {
      await addTask("test-listener", Date.now() - 1000, "notified");
      expect(await executed).to.equal("notified");
    } finally {
      await disableListener();
    }

    await cleanupRedis();
  });
  it("should use lazyConnect when duplicating client", async () => {
    const client = await GetClient();
    const originalDuplicate = client.duplicate.bind(client);
    let duplicateOptions: Parameters<typeof client.duplicate>[0];

    client.duplicate = (override) => {
      duplicateOptions = override;
      return originalDuplicate(override);
    };

    try {
      await enableListener();
      expect(duplicateOptions).to.deep.include({ lazyConnect: true });
      await disableListener();
    } finally {
      client.duplicate = originalDuplicate;
    }
  });
});

describe("Redis Scheduler - one batch at a time", () => {
  it("should not start an armed timer's batch while another batch runs", async () => {
    await cleanupRedis();
    const handler = overlapHandler("test-overlap-timer", { slow: 600 });

    await addTask("test-overlap-timer", Date.now() + 200, "timed");
    await updateTimer();
    await addTask("test-overlap-timer", Date.now() - 1, "slow");
    await updateTimer();

    expect(handler.started).to.deep.equal(["slow", "timed"]);
    expect(handler.most).to.equal(1);

    await cleanupRedis();
  });
  it("should not start a batch from a direct runTasks call while another batch runs", async () => {
    await cleanupRedis();
    const handler = overlapHandler("test-overlap-direct", { first: 100 });
    const client = await GetClient();

    await client.zadd(RedisKey, Date.now() - 1, "test-overlap-direct:first");
    const first = runTasks();
    await handler.firstStart;
    await client.zadd(RedisKey, Date.now() - 1, "test-overlap-direct:second");
    await runTasks();
    await first;

    expect(handler.started).to.deep.equal(["first", "second"]);
    expect(handler.most).to.equal(1);

    await cleanupRedis();
  });
});

/**
 * Registers a handler that records the order tasks start in and the most
 * handlers running at once; `firstStart` resolves when a handler first starts.
 * @param delays - how long the task with each info runs, in milliseconds
 */
function overlapHandler(
  name: string,
  delays: Readonly<Record<string, number>>,
) {
  let running = 0;
  let markStarted = () => {};
  const seen = {
    started: new Array<string>(),
    most: 0,
    firstStart: new Promise<void>((resolve) => {
      markStarted = resolve;
    }),
  };
  setHandler(name, async (taskInfo: string) => {
    running++;
    seen.most = Math.max(seen.most, running);
    seen.started.push(taskInfo);
    markStarted();
    await delay(Object.hasOwn(delays, taskInfo) ? delays[taskInfo] : 0);
    running--;
  });
  return seen;
}

describe("Redis Scheduler - runTasks", () => {
  it("should execute due tasks", async () => {
    await cleanupRedis();
    const results: string[] = [];
    setHandler("test-run", (taskInfo: string) => {
      results.push(taskInfo);
    });

    const client = await GetClient();
    await client.zadd(RedisKey, Date.now() - 1000, "test-run:payload1");
    await client.zadd(RedisKey, Date.now() - 500, "test-run:payload2");

    await runTasks();

    expect(results).to.include("payload1");
    expect(results).to.include("payload2");

    const remaining = await client.zrange(RedisKey, 0, -1);
    expect(remaining).to.have.length(0);

    await cleanupRedis();
  });
  it("should not execute future tasks", async () => {
    await cleanupRedis();
    const results: string[] = [];
    setHandler("test-future", (taskInfo: string) => {
      results.push(taskInfo);
    });

    const client = await GetClient();
    await client.zadd(RedisKey, Date.now() + 60000, "test-future:future-data");

    await runTasks();

    expect(results).to.have.length(0);

    const remaining = await client.zrange(RedisKey, 0, -1);
    expect(remaining).to.have.length(1);

    await cleanupRedis();
  });
  it("should keep a task rescheduled while due tasks are collected", async () => {
    await cleanupRedis();
    const results: string[] = [];
    setHandler("test-reschedule", (taskInfo: string) => {
      results.push(taskInfo);
    });

    const client = await GetClient();
    const later = Date.now() + 60000;
    await client.zadd(RedisKey, Date.now() - 1000, "test-reschedule:renewal");

    await Promise.all([
      runTasks(),
      addTask("test-reschedule", later, "renewal"),
    ]);

    expect(results).to.deep.equal(["renewal"]);
    expect(await client.zscore(RedisKey, "test-reschedule:renewal")).to.equal(
      String(later),
    );

    await cleanupRedis();
  });
  it("should keep due tasks when reading them fails", async () => {
    await cleanupRedis();
    const results: string[] = [];
    setHandler("test-read-failure", (taskInfo: string) => {
      results.push(taskInfo);
    });

    const client = await GetClient();
    const due = Date.now() - 1000;
    await client.zadd(RedisKey, due, "test-read-failure:renewal");

    expect(await runTasksWithFailedRead()).to.equal(true);
    expect(results).to.deep.equal([]);
    expect(await client.zscore(RedisKey, "test-read-failure:renewal")).to.equal(
      String(due),
    );

    await cleanupRedis();
  });
  it("should run the due tasks when their take is sent twice", async () => {
    await cleanupRedis();
    const results: string[] = [];
    setHandler("test-resent-take", (taskInfo: string) => {
      results.push(taskInfo);
    });

    const client = await GetClient();
    await client.zadd(RedisKey, Date.now() - 1000, "test-resent-take:wake");
    await client.zadd(RedisKey, Date.now() + 60000, "test-resent-take:later");

    const takenKeys = () => client.keys("{SchedulerUtil.Tasks}:taken:*");
    const recordsBefore = (await takenKeys()).length;

    await runTasksWithResentTake();

    expect(results).to.deep.equal(["wake"]);
    expect(await client.zrange(RedisKey, 0, -1)).to.deep.equal([
      "test-resent-take:later",
    ]);
    expect(await takenKeys()).to.have.length(recordsBefore + 1);

    await cleanupRedis();
  });
});

/**
 * Runs `runTasks()` while the client sends each script twice and answers the
 * second run, as ioredis does when it resends a command whose answer a dead
 * socket lost (`socketTimeout`, then `autoResendUnfulfilledCommands`).
 */
async function runTasksWithResentTake(): Promise<void> {
  const client = await GetClient();
  const send = client.eval.bind(client);
  const resent = mock.method(
    client,
    "eval",
    async (...args: Parameters<typeof send>) => {
      await send(...args);
      return send(...args);
    },
  );
  try {
    await runTasks();
  } finally {
    resent.mock.restore();
  }
}

describe("Redis Scheduler - runTasks failure", () => {
  it("should run due tasks on the next timer refresh after a failed batch", async () => {
    await cleanupRedis();
    const results: string[] = [];
    setHandler("test-unlock", (taskInfo: string) => {
      results.push(taskInfo);
    });

    const client = await GetClient();
    await client.zadd(RedisKey, Date.now() - 1000, "test-unlock:after-failure");

    expect(await runTasksWithFailedRead()).to.equal(true);
    await updateTimer();

    expect(results).to.deep.equal(["after-failure"]);
    expect(await client.zrange(RedisKey, 0, -1)).to.deep.equal([]);

    await cleanupRedis();
  });
});

/**
 * Runs `runTasks()` while the mock fails its first read of the task set.
 * @returns whether the read failed and `runTasks()` rejected
 */
async function runTasksWithFailedRead(): Promise<boolean> {
  const client = await GetClient();
  if (!isMockClient(client))
    throw new Error("The test project must use the Redis mock");
  const store = client.data;
  let failed = false;
  const failFirstRead = (key: string) => {
    if (!failed && key === RedisKey) {
      failed = true;
      throw new Error("ERR injected read failure");
    }
  };
  client.data = {
    ...store,
    get: (key) => (failFirstRead(key), store.get(key)),
    has: (key) => (failFirstRead(key), store.has(key)),
  };
  try {
    await runTasks();
    return false;
  } catch {
    return failed;
  } finally {
    client.data = store;
  }
}

interface MockStore {
  get(key: string): ReadonlyMap<string, string> | undefined;
  has(key: string): boolean;
}

function isMockClient<T extends object>(
  client: T,
): client is T & { data: MockStore } {
  if (!("data" in client)) {
    return false;
  }
  const { data } = client;
  return (
    typeof data === "object" &&
    data !== null &&
    "get" in data &&
    typeof data.get === "function" &&
    "has" in data &&
    typeof data.has === "function"
  );
}

describe("Redis Scheduler - timer", () => {
  it("should not keep the process alive while waiting for the next task", async () => {
    await cleanupRedis();
    const fired = new Promise<void>((resolve) => {
      setHandler("test-timer-handle", () => resolve());
    });
    const client = await GetClient();
    await client.zadd(RedisKey, Date.now() + 50, "test-timer-handle:soon");
    await runTasks();
    await fired;
    await delay(10);

    const timeoutsBefore = liveTimeouts();
    await client.zadd(RedisKey, Date.now() + 60_000, "test-timer-handle:later");
    await updateTimer();
    expect(liveTimeouts()).to.equal(timeoutsBefore);

    await cleanupRedis();
  });
  it("should still run the next task when the first is removed while the timer refreshes", async () => {
    await cleanupRedis();
    const ran = new Promise<string>((resolve) => {
      setHandler("test-remove-race", resolve);
    });
    const client = await GetClient();
    await client.zadd(RedisKey, Date.now() + 50, "test-remove-race:first");
    await client.zadd(RedisKey, Date.now() + 100, "test-remove-race:second");

    const zrange = client.zrange.bind(client);
    let removed = false;
    client.zrange = async (
      key: string,
      start: number | string,
      stop: number | string,
      withScores?: string | ((...args: never[]) => void),
    ) => {
      if (withScores !== "WITHSCORES") {
        throw new Error("the zrange stub serves only WITHSCORES reads");
      }
      const reply = await zrange(key, start, stop, withScores);
      if (!removed && key === RedisKey) {
        removed = true;
        await removeTask("test-remove-race", "first");
      }
      return reply;
    };
    try {
      await updateTimer();
    } finally {
      client.zrange = zrange;
    }

    expect(removed).to.equal(true);
    expect(await withinMs(ran, 1000)).to.equal("second");

    await cleanupRedis();
  });
});

async function withinMs<T>(
  promise: Promise<T>,
  ms: number,
): Promise<T | "timed out"> {
  let timeout: NodeJS.Timeout | undefined;
  const expired = new Promise<"timed out">((resolve) => {
    timeout = setTimeout(() => resolve("timed out"), ms);
  });
  try {
    return await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timeout);
  }
}

describe("Redis Scheduler - retry logic", () => {
  it("should retry failed tasks up to 3 times", async () => {
    await cleanupRedis();
    let callCount = 0;
    setHandler("test-retry", () => {
      callCount++;
      throw new Error("intentional failure");
    });

    const client = await GetClient();
    await client.zadd(RedisKey, Date.now() - 1000, "test-retry:retry-data");

    await runTasks();
    expect(callCount).to.equal(1);

    const retryMembers = await client.zrange(RedisKey, 0, -1);
    expect(retryMembers).to.have.length(1);
    expect(retryMembers[0]).to.match(/^RETRY-1:test-retry:retry-data$/);

    await cleanupRedis();
  });
  it("should run the rest of the batch when a retry write fails", async () => {
    await cleanupRedis();
    const calls: string[] = [];
    setHandler("test-retry-write", (taskInfo: string) => {
      calls.push(taskInfo);
      throw new Error("intentional failure");
    });

    const client = await GetClient();
    await client.zadd(RedisKey, Date.now() - 2000, "test-retry-write:p");
    await client.zadd(RedisKey, Date.now() - 1000, "test-retry-write:q");
    const zadd = client.zadd.bind(client);
    let writeFailures = 0;
    Reflect.set(
      client,
      "zadd",
      (key: string, score: number, member: string) => {
        if (writeFailures === 0) {
          writeFailures++;
          return Promise.reject(new Error("READONLY injected write failure"));
        }
        return zadd(key, score, member);
      },
    );

    try {
      await runTasks();
    } finally {
      Reflect.set(client, "zadd", zadd);
    }

    expect(writeFailures).to.equal(1);
    expect(calls).to.deep.equal(["p", "q"]);
    expect(await client.zrange(RedisKey, 0, -1)).to.deep.equal([
      "RETRY-1:test-retry-write:q",
    ]);

    await cleanupRedis();
  });
});

async function rejectionMessage(
  promise: Promise<unknown>,
): Promise<string | undefined> {
  try {
    await promise;
  } catch (err) {
    return err instanceof Error ? err.message : undefined;
  }
  return undefined;
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function liveTimeouts(): number {
  return process
    .getActiveResourcesInfo()
    .filter((resource) => resource === "Timeout").length;
}
