import { mock } from "node:test";
import { expect } from "chai";
import { GetClient } from "@antelopejs/interface-redis";
import { Logging } from "@antelopejs/interface-core/logging";
import { addTask, runTasks, setHandler } from "../index";

const RedisKey = "SchedulerUtil.Tasks";
const LineTerminators = [
  ["a line feed", "\n"],
  ["a carriage return", "\r"],
  ["a line separator", "\u2028"],
  ["a paragraph separator", "\u2029"],
];

async function clearQueue() {
  await (await GetClient()).del(RedisKey);
}

describe("Redis Scheduler - entry format", () => {
  beforeEach(clearQueue);
  afterEach(clearQueue);

  for (const [name, terminator] of LineTerminators) {
    it(`should run and retry a task whose info holds ${name}`, async () => {
      const taskInfo = `first${terminator}second:${terminator}`;
      const results: string[] = [];
      setHandler("test-line-terminator", (received: string) => {
        results.push(received);
        throw new Error("intentional failure");
      });

      await addTask("test-line-terminator", Date.now() - 1000, taskInfo);
      await runTasks();

      const client = await GetClient();
      const [retry] = await client.zrange(RedisKey, 0, -1);
      expect(retry).to.equal(`RETRY-1:test-line-terminator:${taskInfo}`);
      await client.zadd(RedisKey, Date.now() - 1000, retry);
      await runTasks();

      expect(results).to.deep.equal([taskInfo, taskInfo]);
    });
  }

  it("should log a due entry without a handler name and run the rest of the batch", async () => {
    const results: string[] = [];
    setHandler("test-malformed", (taskInfo: string) => {
      results.push(taskInfo);
    });
    const client = await GetClient();
    await client.zadd(RedisKey, Date.now() - 2000, "no\nseparator");
    await client.zadd(RedisKey, Date.now() - 1000, "test-malformed:next");

    const logged = mock.method(Logging, "Error", () => {});
    try {
      await runTasks();
    } finally {
      logged.mock.restore();
    }

    const lines = logged.mock.calls.map((call) => String(call.arguments[0]));
    expect(lines).to.have.length(1);
    expect(lines[0]).to.include(String.raw`"no\nseparator"`);
    expect(results).to.deep.equal(["next"]);
  });
});
