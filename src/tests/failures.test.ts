import { mock } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { expect } from "chai";
import { GetClient } from "@antelopejs/interface-redis";
import { Logging } from "@antelopejs/interface-core/logging";
import {
  addTask,
  disableListener,
  enableListener,
  runTasks,
  setHandler,
  updateTimer,
} from "../index";

const RedisKey =
  "{SchedulerUtil.Tasks}:project:@antelopejs/interface-redis-scheduler";

const Channel = "SchedulerUtil";

/** How many keys the script that takes the due tasks names. */
const TakeKeyCount = 3;

type Redis = Awaited<ReturnType<typeof GetClient>>;

async function clearQueue() {
  await (await GetClient()).del(RedisKey);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Registers a handler and resolves with the info of the first task it gets. */
function firstRun(handlerName: string): Promise<string> {
  return new Promise((resolve) => setHandler(handlerName, resolve));
}

/** Runs `body` with the messages published on the scheduler channel. */
async function withMessages(body: (messages: string[]) => Promise<void>) {
  const subscriber = (await GetClient()).duplicate({ lazyConnect: true });
  await subscriber.connect();
  await subscriber.subscribe(Channel);
  const messages = new Array<string>();
  subscriber.on("message", (_channel: string, message: string) => {
    messages.push(message);
  });
  try {
    await body(messages);
  } finally {
    await subscriber.quit();
  }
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

/**
 * Runs `body` while counting the takes, and rejects the hundredth so that a
 * listener that takes in a loop fails the test instead of hanging the run.
 */
async function countTakes(body: () => Promise<void>): Promise<number> {
  const client = await GetClient();
  const send = client.eval.bind(client);
  let takes = 0;
  Reflect.set(client, "eval", (...args: Parameters<typeof send>) => {
    if (args[1] === TakeKeyCount && ++takes >= 100) {
      return Promise.reject(new Error("the listener takes in a loop"));
    }
    return send(...args);
  });
  try {
    await body();
  } finally {
    Reflect.set(client, "eval", send);
  }
  return takes;
}

function heapUsed(): number {
  setFlagsFromString("--expose-gc");
  runInNewContext("gc")();
  return process.memoryUsage().heapUsed;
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

  it("should try again after the timer's batch fails", async () => {
    const ran = firstRun("test-timer-failure");
    const client = await GetClient();
    await client.zadd(RedisKey, Date.now() + 50, "test-timer-failure:due");
    await updateTimer();
    const failure = new Error("READONLY injected take failure");
    const failed = mock.method(client, "eval", () => Promise.reject(failure));
    const logged = mock.method(Logging, "Error", () => {});

    await delay(150);
    failed.mock.restore();

    expect(logged.mock.calls.map((call) => call.arguments[0])).to.deep.equal([
      failure,
    ]);
    expect(await ran).to.equal("due");
  });

  it("should try again after the refresh of an update message fails", async () => {
    const ran = firstRun("test-message-failure");
    const client = await GetClient();
    await enableListener();
    try {
      await delay(20);
      await client.zadd(RedisKey, Date.now() - 1, "test-message-failure:due");
      const failure = new Error("LOADING injected read failure");
      const failed = mock.method(client, "eval", () => Promise.reject(failure));
      const logged = mock.method(Logging, "Error", () => {});

      await client.publish(Channel, "update");
      await delay(50);
      failed.mock.restore();

      expect(logged.mock.calls.map((call) => call.arguments[0])).to.deep.equal([
        failure,
      ]);
      expect(await ran).to.equal("due");
    } finally {
      await disableListener();
    }
  });
});

describe("Redis Scheduler - due times outside the queue's clock", () => {
  beforeEach(clearQueue);
  afterEach(async () => {
    mock.restoreAll();
    await clearQueue();
  });

  it("should run a task with a negative due time once", async () => {
    const results = new Array<string>();
    setHandler("test-past", (taskInfo) => {
      results.push(taskInfo);
    });

    await addTask("test-past", -1, "negative");
    await countTakes(runTasks);

    expect(results).to.deep.equal(["negative"]);
  });

  it("should wait, not take in a loop, for a task due at Infinity", async () => {
    setHandler("test-never", () => {});
    const client = await GetClient();
    await addTask("test-never", Infinity, "never");
    const scoreAsRedisSpellsIt = "inf";
    mock.method(client, "eval", async () => [scoreAsRedisSpellsIt, ""]);

    const takes = await countTakes(async () => {
      await updateTimer();
      await delay(50);
    });

    expect(takes).to.equal(0);
  });
});

describe("Redis Scheduler - telling the other listeners", () => {
  beforeEach(clearQueue);
  afterEach(clearQueue);

  it("should publish an update only when the task becomes the first in the queue", async () => {
    setHandler("test-publish", () => {});
    await withMessages(async (messages) => {
      await addTask("test-publish", Date.now() + 60000, "first");
      await addTask("test-publish", Date.now() + 120000, "later");
      await addTask("test-publish", Date.now() + 30000, "earlier");
      await delay(50);
      expect(messages).to.deep.equal(["update", "update"]);
    });
  });

  it("should publish for a task added while this process runs a batch", async () => {
    await withMessages(async (messages) => {
      setHandler("test-added", () => {});
      setHandler("test-adding", async () => {
        await addTask("test-added", Date.now() + 60000, "from-batch");
        await delay(20);
        expect(messages).to.deep.equal(["update"]);
        messages.push("checked");
      });
      const client = await GetClient();
      await client.zadd(RedisKey, Date.now() - 1, "test-adding:now");

      await runTasks();

      expect(messages).to.include("checked");
    });
  });

  it("should publish when it queues a retry", async () => {
    await withMessages(async (messages) => {
      setHandler("test-retried", () => {
        throw new Error("intentional failure");
      });
      const client = await GetClient();
      await client.zadd(RedisKey, Date.now() - 1, "test-retried:once");
      const logged = mock.method(Logging, "Error", () => {});

      try {
        await runTasks();
        await delay(20);
      } finally {
        logged.mock.restore();
      }

      expect(messages).to.deep.equal(["update"]);
    });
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

  it("should read the queue again when the subscriber reconnects", async () => {
    const ran = firstRun("test-reconnect");
    await withSubscribers(async (opened) => {
      await enableListener();
      try {
        await delay(20);
        const client = await GetClient();
        await client.zadd(RedisKey, Date.now() - 1, "test-reconnect:missed");

        opened[0].emit("ready");

        expect(await Promise.race([ran, delay(200)])).to.equal("missed");
      } finally {
        await disableListener();
      }
    });
  });

  it("should keep the new subscriber when an earlier attempt fails", async () => {
    await withSubscribers(async () => {
      const client = await GetClient();
      const duplicate = client.duplicate.bind(client);
      let attempts = 0;
      client.duplicate = (override) => {
        const connection = duplicate(override);
        if (++attempts === 1) {
          mock.method(connection, "connect", () =>
            Promise.reject(new Error("connect ECONNREFUSED")),
          );
        }
        return connection;
      };

      const first = enableListener().catch(() => "failed");
      const stopped = disableListener().catch(() => "failed");
      const second = enableListener();

      expect(await Promise.all([first, stopped])).to.deep.equal([
        "failed",
        "failed",
      ]);
      await second;
      await disableListener();
    });
  });

  it("should open one subscriber when enableListener is called twice", async () => {
    await withSubscribers(async (opened) => {
      await Promise.all([enableListener(), enableListener()]);
      await enableListener();
      await disableListener();

      expect(opened).to.have.length(1);
    });
  });
});

describe("Redis Scheduler - back-to-back batches", () => {
  beforeEach(clearQueue);
  afterEach(clearQueue);

  it("should keep no memory of the batches that ran", async () => {
    const batches = 20000;
    const client = await GetClient();
    const take = client.eval.bind(client);
    let queued = ["test-backlog:x"];
    let ran = 0;
    let heapAtStart = 0;
    let growth = Infinity;
    setHandler("test-backlog", () => {
      ran++;
      if (ran === 1000) heapAtStart = heapUsed();
      if (ran === batches) growth = heapUsed() - heapAtStart;
      else queued = ["test-backlog:x"];
    });
    Reflect.set(client, "eval", async (_script: string, keyCount: number) =>
      keyCount === TakeKeyCount
        ? queued.splice(0)
        : [queued.length === 0 ? "" : "1", ""],
    );
    try {
      await runTasks();
    } finally {
      Reflect.set(client, "eval", take);
    }

    expect(ran).to.equal(batches);
    expect(growth).to.be.below(5_000_000);
  });
});
