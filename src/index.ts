import path from "node:path";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { GetClient } from "@antelopejs/interface-redis";
import { Logging } from "@antelopejs/interface-core/logging";
import { RegisteringProxy } from "@antelopejs/interface-core";
import { GetRuntimeInfo } from "@antelopejs/interface-core/runtime";

/**
 * Handler function type for processing scheduled tasks
 * @param taskInfo - A string containing the task data, typically JSON-formatted
 */
type HandlerType = (taskInfo: string) => void | Promise<void>;

/** The Redis client that `@antelopejs/interface-redis` provides */
type Redis = Awaited<ReturnType<typeof GetClient>>;

/**
 * Sorted set that every project on the database shared up to 0.2.0. Its tasks
 * still run, but no new one is queued there.
 */
const SharedKey = "SchedulerUtil.Tasks";
/**
 * Prefix of a project's own sorted set, hash-tagged on {@link SharedKey} so
 * that on Redis Cluster one script can reach both.
 */
const ProjectKeyPrefix = `{${SharedKey}}:project:`;
const SchedulerChannel = "SchedulerUtil";
const SchedulerUpdateMessage = "update";
const MaxRetries = 3;
const RetryDelayMs = 5000;
const MaxTimerDelayMs = 86400000;
/**
 * Prefix of a take's answer record, hash-tagged on {@link SharedKey} so that on
 * Redis Cluster the record and the task sets share a slot and the take stays a
 * single-slot script.
 */
const TakenKeyPrefix = `{${SharedKey}}:taken:`;
const TakenRecordTtlMs = 300000;
const RetryPattern = /^(?:RETRY-(\d)+:)?([^:]*):(.*)$/s;
const EntryPattern = /^()([^:]*):(.*)$/s;
/** A handler name that an entry's reader would take for a retry count */
const RetryNamePattern = /^RETRY-\d+$/;

/** Map of registered task handlers by name */
const handlers = new Map<string, HandlerType>();
/** Proxy for registering/unregistering task handlers */
const proxy = new RegisteringProxy<
  (handlerName: string, handler: HandlerType) => void
>();
proxy.onRegister((handlerName: string, handler: HandlerType) => {
  if (handlerName.indexOf(":") !== -1) {
    throw new Error("SchedulerUtil handler name may not contain `:`");
  }
  handlers.set(handlerName, handler);
}, true);
proxy.onUnregister((handlerName) => {
  handlers.delete(handlerName);
});

/**
 * Registers a handler function for a specific task type
 *
 * @param handlerName - Unique identifier for the task type (must not contain ':')
 * @param handler - Function that processes tasks of this type
 *
 * @example
 * ```typescript
 * import { setHandler } from '@antelopejs/interface-redis-scheduler';
 *
 * // Register a handler for email tasks
 * setHandler('send-email', async (taskInfo) => {
 *   const emailData = JSON.parse(taskInfo);
 *   await sendEmail({
 *     to: emailData.recipient,
 *     subject: emailData.subject,
 *     body: emailData.body
 *   });
 * });
 * ```
 */
export function setHandler(handlerName: string, handler: HandlerType) {
  proxy.register(handlerName, handler);
}

/** The key of this project's queue, once read */
let projectKey: Promise<string> | undefined;

async function readProjectKey(): Promise<string> {
  const { projectPath } = await GetRuntimeInfo();
  const manifestPath = path.join(projectPath, "package.json");
  const name = await readPackageName(manifestPath);
  if (name === "") {
    Logging.Warn(
      `SchedulerUtil found no project name in ${manifestPath}: this project shares its task queue with every unnamed project on the Redis database`,
    );
  }
  return ProjectKeyPrefix + name;
}

function isNamedPackage(manifest: unknown): manifest is { name: string } {
  return (
    typeof manifest === "object" &&
    manifest !== null &&
    "name" in manifest &&
    typeof manifest.name === "string"
  );
}

/** @returns the `name` of a package.json, or "" when it has none */
async function readPackageName(manifestPath: string): Promise<string> {
  try {
    const manifest: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
    return isNamedPackage(manifest) ? manifest.name : "";
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return "";
    }
    throw err;
  }
}

async function getProjectKey(): Promise<string> {
  const reading = (projectKey ??= readProjectKey());
  try {
    return await reading;
  } catch (err) {
    if (projectKey === reading) {
      projectKey = undefined;
    }
    throw err;
  }
}

/** Subscriber connection, from enableListener() until disableListener() */
let subscriber: Promise<Redis> | undefined;

async function openSubscriber(): Promise<Redis> {
  const connection = (await GetClient()).duplicate({ lazyConnect: true });
  connection.on("error", (err) => Logging.Error(err));
  try {
    await connection.connect();
    await connection.subscribe(SchedulerChannel);
  } catch (err) {
    connection.disconnect();
    throw err;
  }
  connection.on("message", (channel, message) => {
    if (channel !== SchedulerChannel) {
      return;
    }
    if (message === SchedulerUpdateMessage) {
      runInBackground(updateTimer);
    }
  });
  connection.on("ready", () => runInBackground(updateTimer));
  return connection;
}

const AddTaskScript = `
redis.call("ZREM", KEYS[2], ARGV[2], ARGV[4])
redis.call("ZADD", KEYS[1], ARGV[1], ARGV[2])
local first = redis.call("ZRANGE", KEYS[1], 0, 0, "WITHSCORES")
if first[1] == ARGV[2] or tonumber(first[2]) <= tonumber(ARGV[3]) then
  return 1
end
return 0
`;

function publishUpdate(client: Redis): void {
  client
    .publish(SchedulerChannel, SchedulerUpdateMessage)
    .catch((err: unknown) => Logging.Error(err));
}

/**
 * The entry of a task. A handler named like a retry prefix gets an explicit
 * count of zero in front, so that its name is not read as the count.
 */
function createTaskMember(handlerName: string, taskInfo: string): string {
  const member = `${handlerName}:${taskInfo}`;
  return RetryNamePattern.test(handlerName) ? `RETRY-0:${member}` : member;
}

/**
 * Splits an entry into retry count, handler name and info. Entries queued
 * without the count of zero start with a registered name that reads as a
 * count, followed by no registered name.
 */
function parseTaskMember(member: string): RegExpMatchArray | null {
  const retry = member.match(RetryPattern);
  const isUnprefixed =
    retry &&
    !handlers.has(retry[2]) &&
    handlers.has(member.slice(0, member.indexOf(":")));
  return isUnprefixed ? member.match(EntryPattern) : retry;
}

/**
 * Enables the task execution listener
 * This starts monitoring for scheduled tasks and executes them when due
 *
 * @example
 * ```typescript
 * import { enableListener } from '@antelopejs/interface-redis-scheduler';
 *
 * // During application startup
 * async function startApp() {
 *   // Register task handlers
 *   // ...
 *
 *   // Start the task listener
 *   await enableListener();
 *   console.log('Task scheduler is now active');
 * }
 * ```
 */
export async function enableListener() {
  const opening = (subscriber ??= openSubscriber());
  try {
    await opening;
  } catch (err) {
    if (subscriber === opening) {
      subscriber = undefined;
    }
    throw err;
  }
  runInBackground(updateTimer);
}

/**
 * Closes the Redis notification subscriber that enableListener() opened, and
 * rejects when there is none.
 * This does not clear the pending timer, stop running handlers, or await task completion.
 * Tasks may continue to execute and schedule further timer checks; this is not a full shutdown.
 *
 * @example
 * ```typescript
 * import { disableListener } from '@antelopejs/interface-redis-scheduler';
 *
 * // During application shutdown
 * async function stopApp() {
 *   await disableListener();
 *   console.log('Scheduler notification subscriber closed; task processing may continue');
 * }
 * ```
 */
export async function disableListener() {
  const opened = subscriber;
  if (!opened) {
    throw new Error("SchedulerUtil listener is not enabled");
  }
  subscriber = undefined;
  await (await opened).quit();
}

/**
 * Schedules a task to be executed at a specific time
 *
 * @param handlerName - The registered handler name that will process this task
 * @param dueTime - Unix timestamp (milliseconds) when the task should be executed
 * @param taskInfo - String containing any data needed by the handler (typically JSON)
 * @throws Error if the handler name is not registered
 *
 * @example
 * ```typescript
 * import { addTask } from '@antelopejs/interface-redis-scheduler';
 *
 * // Schedule a task for future execution
 * async function schedulePasswordReminder(userId: string) {
 *   // Schedule for 3 days from now
 *   const dueTime = Date.now() + 3 * 24 * 60 * 60 * 1000;
 *
 *   const taskInfo = JSON.stringify({
 *     userId,
 *     type: 'password_reminder',
 *     createdAt: new Date().toISOString()
 *   });
 *
 *   await addTask('send-email', dueTime, taskInfo);
 *   console.log(`Password reminder scheduled for user ${userId}`);
 * }
 * ```
 */
export async function addTask(
  handlerName: string,
  dueTime: number,
  taskInfo: string,
) {
  if (!handlers.has(handlerName)) {
    throw new Error(`Unknown SchedulerUtil handler: ${handlerName}`);
  }

  const client = await GetClient();
  const firstTaskChangedOrDue = await client.eval(
    AddTaskScript,
    2,
    await getProjectKey(),
    SharedKey,
    dueTime,
    createTaskMember(handlerName, taskInfo),
    Date.now(),
    `${handlerName}:${taskInfo}`,
  );
  if (firstTaskChangedOrDue === 1) {
    publishUpdate(client);
  }
}

/**
 * Removes a previously scheduled task
 *
 * @param handlerName - The handler name associated with the task
 * @param taskInfo - The exact task info string used when scheduling the task
 * @throws Error if the handler name is not registered
 *
 * @example
 * ```typescript
 * import { removeTask } from '@antelopejs/interface-redis-scheduler';
 *
 * // Cancel a previously scheduled reminder
 * async function cancelReminder(userId: string) {
 *   const taskInfo = JSON.stringify({
 *     userId,
 *     type: 'password_reminder',
 *     createdAt: '2023-04-05T12:00:00.000Z' // Must match exactly
 *   });
 *
 *   await removeTask('send-email', taskInfo);
 *   console.log(`Reminder canceled for user ${userId}`);
 * }
 * ```
 */
export async function removeTask(handlerName: string, taskInfo: string) {
  if (!handlers.has(handlerName)) {
    throw new Error(`Unknown SchedulerUtil handler: ${handlerName}`);
  }
  const client = await GetClient();
  const member = createTaskMember(handlerName, taskInfo);
  await client.zrem(await getProjectKey(), member);
  await client.zrem(SharedKey, member, `${handlerName}:${taskInfo}`);
}

/** Flag to prevent concurrent task execution */
let locked = false;
/** Timer for scheduling the next task check */
let timer: NodeJS.Timeout;
/** Timer that reads the queue again after a background run failed */
let recoveryTimer: NodeJS.Timeout | undefined;

/**
 * Runs a step that has no caller to reject to: a failure is logged, and the
 * queue is read again {@link RetryDelayMs} later
 */
function runInBackground(step: () => Promise<void>): void {
  step().catch((err: unknown) => {
    Logging.Error(err);
    clearTimeout(recoveryTimer);
    recoveryTimer = setTimeout(
      () => runInBackground(updateTimer),
      RetryDelayMs,
    ).unref();
  });
}

/**
 * Updates the timer for the next task execution
 * This is called internally whenever the task schedule changes
 * The timer does not keep the process alive on its own; the task stays
 * queued in Redis when the process exits first.
 */
export async function updateTimer() {
  if (await armTimer()) {
    await runTasks();
  }
}

/**
 * Lua function that tells whether an entry of the shared set names a handler
 * of this process, whose names are the script's arguments from `firstName` on.
 * An entry that names none may belong to another project. It reads an entry as
 * {@link parseTaskMember} does.
 */
function defineIsOwned(firstName: number): string {
  return `
local names = {}
for i = ${firstName}, #ARGV do
  names[ARGV[i]] = true
end
local function isOwned(entry)
  local first, rest = string.match(entry, "^([^:]*):(.*)$")
  if not first then
    return false
  end
  local second = string.match(first, "^RETRY%-%d+$") and string.match(rest, "^([^:]*):")
  return names[first] or (second and names[second]) or false
end
`;
}

/**
 * Answers the score of the first task in the project's set, then the score of
 * the first owned task in the shared set, each "" when there is none.
 */
const ReadFirstScoresScript = `${defineIsOwned(1)}
local function firstOwnedScore()
  for start = 0, redis.call("ZCARD", KEYS[2]) - 1, 100 do
    local batch = redis.call("ZRANGE", KEYS[2], start, start + 99, "WITHSCORES")
    for i = 1, #batch, 2 do
      if isOwned(batch[i]) then
        return batch[i + 1]
      end
    end
  end
  return ""
end
local first = redis.call("ZRANGE", KEYS[1], 0, 0, "WITHSCORES")
return { first[2] or "", firstOwnedScore() }
`;

/** @returns the due time of the first queued task, or Infinity without one */
async function readFirstDueTime(client: Redis): Promise<number> {
  const scores = await client.eval(
    ReadFirstScoresScript,
    2,
    await getProjectKey(),
    SharedKey,
    ...handlers.keys(),
  );
  const dueTimes = (Array.isArray(scores) ? scores.map(String) : [])
    .filter((score) => score !== "")
    .map((score) => Number(score.replace(/inf$/, "Infinity")));
  return Math.min(...dueTimes);
}

/**
 * Arms the timer for the first queued task, unless a batch runs
 * @returns whether that task is already due
 */
async function armTimer(): Promise<boolean> {
  if (locked) {
    return false;
  }

  const client = await GetClient();
  const dueTime = await readFirstDueTime(client);
  if (dueTime === Infinity) {
    return false;
  }
  if (dueTime < Date.now()) {
    return true;
  }
  clearTimeout(timer);
  timer = setTimeout(
    () => runInBackground(runTasks),
    Math.min(dueTime - Date.now(), MaxTimerDelayMs),
  ).unref();
  return false;
}

/**
 * Takes the due tasks once per take id. A Redis client resends a command whose
 * answer did not come (ioredis `socketTimeout`, then `autoResendUnfulfilledCommands`),
 * and a second run would find the tasks already removed and answer none: the
 * take's answer is kept under its id, after a marker element, and a second run
 * answers it again. The due tasks this process owns in the shared set first move
 * to the project's set, so that a batch holds both in the order they fell due.
 */
const TakeDueTasksScript = `${defineIsOwned(3)}
if redis.call("EXISTS", KEYS[2]) == 1 then
  return redis.call("LRANGE", KEYS[2], 1, -1)
end
for _, task in ipairs(redis.call("ZRANGEBYSCORE", KEYS[3], "-inf", ARGV[1])) do
  if isOwned(task) then
    redis.call("ZADD", KEYS[1], redis.call("ZSCORE", KEYS[3], task), task)
    redis.call("ZREM", KEYS[3], task)
  end
end
local due = redis.call("ZRANGEBYSCORE", KEYS[1], "-inf", ARGV[1])
redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", ARGV[1])
redis.call("RPUSH", KEYS[2], "taken")
for _, task in ipairs(due) do
  redis.call("RPUSH", KEYS[2], task)
end
redis.call("PEXPIRE", KEYS[2], ARGV[2])
return due
`;

async function takeDueTasks(client: Redis, key: string): Promise<string[]> {
  const tasks = await client.eval(
    TakeDueTasksScript,
    3,
    key,
    `${TakenKeyPrefix}${randomUUID()}`,
    SharedKey,
    Date.now(),
    TakenRecordTtlMs,
    ...handlers.keys(),
  );
  return Array.isArray(tasks) ? tasks.map(String) : [];
}

/**
 * Executes all due tasks
 * This is called internally by the timer when tasks are due for execution
 * It includes automatic retry logic for failed tasks
 * While a batch runs in this process, it returns at once, so one listener runs
 * one handler at a time. After a batch, it starts the next one while tasks are
 * due, then arms the timer. A failure rejects the call; the scheduler's own
 * calls log it and read the queue again later
 */
export async function runTasks() {
  if (locked) {
    return;
  }
  do {
    locked = true;
    try {
      await runDueTasks();
    } finally {
      locked = false;
    }
  } while ((await armTimer()) && !locked);
}

async function runDueTasks() {
  const client = await GetClient();
  const key = await getProjectKey();
  const tasks = await takeDueTasks(client, key);
  for (const task of tasks) {
    const m = parseTaskMember(task);
    if (!m) {
      Logging.Error(
        `SchedulerUtil dropped a due entry that is not "handlerName:taskInfo": ${JSON.stringify(task)}`,
      );
      continue;
    }
    try {
      await handlers.get(m[2])?.(m[3]);
    } catch (err) {
      Logging.Error(err);
      const retryCount = m[1] ? parseInt(m[1], 10) : 0;
      if (retryCount < MaxRetries) {
        await client
          .zadd(
            key,
            Date.now() + RetryDelayMs,
            `RETRY-${retryCount + 1}:${m[2]}:${m[3]}`,
          )
          .then(() => publishUpdate(client))
          .catch((writeErr: unknown) => Logging.Error(writeErr));
      }
    }
  }
}
