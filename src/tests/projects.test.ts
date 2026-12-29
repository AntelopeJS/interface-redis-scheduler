import path from "node:path";
import { tmpdir } from "node:os";
import { mock } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { expect } from "chai";
import * as runtime from "@antelopejs/interface-core/runtime";
import { GetClient } from "@antelopejs/interface-redis";
import { Logging } from "@antelopejs/interface-core/logging";

type Scheduler = typeof import("../index");

const SharedKey = "SchedulerUtil.Tasks";

const folders = new Array<string>();

async function clearQueues() {
  const client = await GetClient();
  await client.del(SharedKey, ...(await client.keys("*:project:*")));
}

async function cleanUp() {
  await clearQueues();
  await Promise.all(
    folders.splice(0).map((folder) => rm(folder, { recursive: true })),
  );
}

/** Loads the scheduler as a process of the project whose package.json is given. */
async function startProject(manifest?: { name?: string }): Promise<Scheduler> {
  const projectPath = await mkdtemp(path.join(tmpdir(), "scheduler-project-"));
  folders.push(projectPath);
  if (manifest) {
    await writeFile(
      path.join(projectPath, "package.json"),
      JSON.stringify(manifest),
    );
  }
  delete require.cache[require.resolve("../index")];
  const scheduler = await import("../index");
  const runtimeInfo = mock.method(runtime, "GetRuntimeInfo", async () => ({
    dev: false,
    env: "default",
    projectPath,
  }));
  try {
    await scheduler.updateTimer();
  } finally {
    runtimeInfo.mock.restore();
  }
  return scheduler;
}

/** Registers a handler that lists what it runs as `<label> <info>`. */
function record(
  scheduler: Scheduler,
  handlerName: string,
  label: string,
  ran: string[],
) {
  scheduler.setHandler(handlerName, (info) => {
    ran.push(`${label} ${info}`);
  });
}

describe("Redis Scheduler - projects on one Redis database", () => {
  beforeEach(clearQueues);
  afterEach(cleanUp);

  it("should leave a due task to the project that queued it", async () => {
    const ran = new Array<string>();
    const shop = await startProject({ name: "shop" });
    const blog = await startProject({ name: "blog" });
    record(shop, "invoice", "shop", ran);
    record(blog, "digest", "blog", ran);
    await shop.addTask("invoice", Date.now() - 1000, "s1");
    await blog.addTask("digest", Date.now() - 1000, "b1");

    await blog.runTasks();
    await shop.runTasks();

    expect(ran).to.deep.equal(["blog b1", "shop s1"]);
  });

  it("should tell apart two projects that use the same handler name and info", async () => {
    const ran = new Array<string>();
    const shop = await startProject({ name: "shop" });
    const blog = await startProject({ name: "blog" });
    record(shop, "renewal", "shop", ran);
    record(blog, "renewal", "blog", ran);
    await shop.addTask("renewal", Date.now() - 1000, "1");
    await blog.addTask("renewal", Date.now() - 1000, "1");

    await blog.removeTask("renewal", "1");
    await blog.runTasks();
    await shop.runTasks();

    expect(ran).to.deep.equal(["shop 1"]);
  });

  it("should give one queue to two processes of a project", async () => {
    const ran = new Array<string>();
    const web = await startProject({ name: "shop" });
    const worker = await startProject({ name: "shop" });
    record(web, "invoice", "web", ran);
    record(worker, "invoice", "worker", ran);
    await web.addTask("invoice", Date.now() - 1000, "s1");

    await worker.runTasks();
    await web.runTasks();

    expect(ran).to.deep.equal(["worker s1"]);
  });

  it("should warn and still run the tasks of a project without a name", async () => {
    const ran = new Array<string>();
    const warned = mock.method(Logging, "Warn", () => {});
    try {
      for (const manifest of [undefined, {}]) {
        const unnamed = await startProject(manifest);
        record(unnamed, "invoice", "unnamed", ran);
        await unnamed.addTask("invoice", Date.now() - 1000, "s1");
        await unnamed.runTasks();
      }
    } finally {
      warned.mock.restore();
    }

    expect(ran).to.deep.equal(["unnamed s1", "unnamed s1"]);
    expect(warned.mock.callCount()).to.equal(2);
  });
});

describe("Redis Scheduler - tasks queued under the key all projects shared", () => {
  beforeEach(clearQueues);
  afterEach(cleanUp);

  it("should run each of them once, in the project that has its handler", async () => {
    const ran = new Array<string>();
    const shop = await startProject({ name: "shop" });
    const secondShop = await startProject({ name: "shop" });
    const blog = await startProject({ name: "blog" });
    record(shop, "invoice", "shop", ran);
    record(secondShop, "invoice", "shop", ran);
    record(blog, "digest", "blog", ran);
    const client = await GetClient();
    const due = Date.now() - 1000;
    await client.zadd(SharedKey, due, "invoice:s1", due, "digest:b1");
    await client.zadd(SharedKey, due + 1, "RETRY-2:invoice:s2");

    await Promise.all([shop.runTasks(), secondShop.runTasks()]);
    await blog.runTasks();
    await Promise.all([shop.runTasks(), secondShop.runTasks()]);

    expect(ran).to.deep.equal(["shop s1", "shop s2", "blog b1"]);
    expect(await client.zcard(SharedKey)).to.equal(0);
  });

  it("should run them in due order with the project's own tasks", async () => {
    const ran = new Array<string>();
    const shop = await startProject({ name: "shop" });
    record(shop, "invoice", "shop", ran);
    const now = Date.now();
    await shop.addTask("invoice", now - 3000, "first");
    await shop.addTask("invoice", now - 1000, "third");
    await (await GetClient()).zadd(SharedKey, now - 2000, "invoice:second");

    await shop.runTasks();

    expect(ran).to.deep.equal(["shop first", "shop second", "shop third"]);
  });

  it("should wake for one due later while another project's stays overdue", async () => {
    const shop = await startProject({ name: "shop" });
    const ran = new Promise<string>((resolve) =>
      shop.setHandler("invoice", resolve),
    );
    const client = await GetClient();
    await client.zadd(SharedKey, Date.now() - 1000, "digest:b1");
    await client.zadd(SharedKey, Date.now() + 50, "invoice:s1");

    await shop.updateTimer();

    expect(await ran).to.equal("s1");
    expect(await client.zrange(SharedKey, 0, -1)).to.deep.equal(["digest:b1"]);
  });

  it("should reschedule or remove one instead of running it twice", async () => {
    const ran = new Array<string>();
    const shop = await startProject({ name: "shop" });
    record(shop, "invoice", "shop", ran);
    const client = await GetClient();
    const due = Date.now() - 1000;
    await client.zadd(SharedKey, due, "invoice:moved", due, "invoice:removed");

    await shop.addTask("invoice", Date.now() + 60000, "moved");
    await shop.removeTask("invoice", "removed");
    await shop.runTasks();

    expect(ran).to.deep.equal([]);
    expect(await client.zcard(SharedKey)).to.equal(0);
  });
});
