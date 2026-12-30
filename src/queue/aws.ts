import {
  type AttributeValue,
  ConditionalCheckFailedException,
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  ScanCommand,
  UpdateItemCommand,
} from "@aws-sdk/client-dynamodb";
import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import * as v from "valibot";
import type { StepUpdate } from "../adapters/types.js";
import type { RepoRef } from "../github/port.js";
import type { QueueConfig } from "../policy/schema.js";
import { type Job, type JobResult, jobSchema } from "./job.js";
import type { Delivery, JobBoard, JobRecord, JobState, WorkerQueue, WorkerStatus } from "./port.js";

/**
 * The keys of the table. The worker's identity may touch `worker` and `job#…` only
 * (`infra/aws/stack.ts`), so it cannot write that a review was posted.
 */
const WORKER_KEY = "worker";
const jobKey = (id: string) => `job#${id}`;
const postKey = (id: string) => `post#${id}`;
/** Records outlive the longest time SQS keeps a message (14 days). */
const KEEP_SECONDS = 30 * 86_400;
const expiry = (at: number) => Math.floor(at / 1000) + KEEP_SECONDS;
/** A run that claimed a result and has not posted it by then was stopped. */
const POSTING_LEASE_MS = 10 * 60_000;
/** DynamoDB takes 400 KB per item; the rest of the item is small. */
const MAX_RESULT_BYTES = 350_000;
/** Until the worker has taken the job; it then extends the time itself. */
const RECEIVE_VISIBILITY_SECONDS = 300;

type Item = Record<string, AttributeValue>;
const s = (value: string): AttributeValue => ({ S: value });
const n = (value: number): AttributeValue => ({ N: String(value) });
const conflict = (e: unknown) => e instanceof ConditionalCheckFailedException;

function toRecord(item: Item | undefined): JobRecord | null {
  if (!item?.job?.S) return null;
  return {
    job: v.parse(jobSchema, JSON.parse(item.job.S)),
    state: (item.state?.S ?? "queued") as JobState,
    ...(item.result?.S ? { result: JSON.parse(item.result.S) as unknown } : {}),
    ...(item.error?.S ? { error: item.error.S } : {}),
  };
}

/**
 * The queue on AWS: messages in SQS, everything about a job in one DynamoDB table. Every
 * change of a job's state is conditional, since SQS may deliver a message more than once and
 * several runs may look at the same job.
 */
export class AwsQueue implements JobBoard, WorkerQueue {
  private readonly sqs: Pick<SQSClient, "send">;
  private readonly db: Pick<DynamoDBClient, "send">;

  constructor(
    private readonly config: QueueConfig,
    clients?: { sqs: Pick<SQSClient, "send">; db: Pick<DynamoDBClient, "send"> },
    private readonly now: () => Date = () => new Date(),
  ) {
    const region = { region: config.region };
    this.sqs = clients?.sqs ?? new SQSClient(region);
    this.db = clients?.db ?? new DynamoDBClient(region);
  }

  private async read(id: string): Promise<Item | undefined> {
    const out = await this.db.send(
      new GetItemCommand({
        TableName: this.config.table,
        Key: { id: s(id) },
        ConsistentRead: true,
      }),
    );
    return out.Item;
  }

  /** One conditional update; false when the condition did not hold. */
  private async change(
    id: string,
    update: string,
    values: Item,
    condition?: string,
  ): Promise<boolean> {
    // Only the names the expressions use: DynamoDB rejects unused ones.
    const names = Object.fromEntries(
      [...`${update} ${condition ?? ""}`.matchAll(/#(\w+)/g)].map((m) => [m[0], m[1] as string]),
    );
    try {
      await this.db.send(
        new UpdateItemCommand({
          TableName: this.config.table,
          Key: { id: s(id) },
          UpdateExpression: update,
          ExpressionAttributeValues: values,
          ...(Object.keys(names).length > 0 ? { ExpressionAttributeNames: names } : {}),
          ...(condition ? { ConditionExpression: condition } : {}),
        }),
      );
      return true;
    } catch (e) {
      if (conflict(e)) return false;
      throw e;
    }
  }

  private async send(job: Job, delaySeconds = 0): Promise<void> {
    await this.sqs.send(
      new SendMessageCommand({
        QueueUrl: this.config.queue_url,
        MessageBody: JSON.stringify(job),
        ...(delaySeconds > 0 ? { DelaySeconds: Math.min(delaySeconds, 900) } : {}),
      }),
    );
  }

  async submit(job: Job): Promise<JobRecord> {
    const at = this.now().getTime();
    let send = true;
    try {
      await this.db.send(
        new PutItemCommand({
          TableName: this.config.table,
          Item: {
            id: s(jobKey(job.id)),
            repo: s(`${job.repo.owner}/${job.repo.repo}`.toLowerCase()),
            job: s(JSON.stringify(job)),
            state: s("queued"),
            createdAt: n(at),
            expiresAt: n(expiry(at)),
          },
          ConditionExpression: "attribute_not_exists(#id) OR #state = :failed",
          ExpressionAttributeNames: { "#state": "state", "#id": "id" },
          ExpressionAttributeValues: { ":failed": s("failed") },
        }),
      );
    } catch (e) {
      if (!conflict(e)) throw e;
      // It exists. Without `sentAt` the run that made it stopped before it sent the message.
      const item = await this.read(jobKey(job.id));
      const record = toRecord(item);
      if (record && (record.state !== "queued" || item?.sentAt)) return record;
      send = record !== null;
    }
    if (send) {
      await this.send(job);
      await this.change(jobKey(job.id), "SET #sentAt = :at", { ":at": n(at) });
    }
    return { job, state: "queued" };
  }

  async get(id: string): Promise<JobRecord | null> {
    return toRecord(await this.read(jobKey(id)));
  }

  async worker(): Promise<WorkerStatus | null> {
    const item = await this.read(WORKER_KEY);
    if (!item?.seenAt?.N) return null;
    return {
      seenAt: new Date(Number(item.seenAt.N)),
      ...(item.paused?.S ? { paused: item.paused.S } : {}),
    };
  }

  claimPosting(id: string): Promise<boolean> {
    const at = this.now().getTime();
    return this.change(
      postKey(id),
      "SET #postingAt = :at, #expiresAt = :end",
      { ":at": n(at), ":old": n(at - POSTING_LEASE_MS), ":end": n(expiry(at)) },
      "attribute_not_exists(#posted) AND (attribute_not_exists(#postingAt) OR #postingAt < :old)",
    );
  }

  async posted(id: string): Promise<StepUpdate | null> {
    const item = await this.read(postKey(id));
    return item?.posted?.S ? (JSON.parse(item.posted.S) as StepUpdate) : null;
  }

  async recordPosted(id: string, update: StepUpdate): Promise<void> {
    await this.change(postKey(id), "SET #posted = :p, #expiresAt = :end", {
      ":p": s(JSON.stringify(update)),
      ":end": n(expiry(this.now().getTime())),
    });
  }

  async uncollected(repo: RepoRef): Promise<JobRecord[]> {
    // The table holds a month of jobs of a few repositories: a scan is small and rare.
    const out: JobRecord[] = [];
    let from: Item | undefined;
    do {
      const page = await this.db.send(
        new ScanCommand({
          TableName: this.config.table,
          FilterExpression:
            "#repo = :repo AND #state IN (:done, :failed) AND attribute_not_exists(#collectedAt)",
          ExpressionAttributeNames: {
            "#state": "state",
            "#repo": "repo",
            "#collectedAt": "collectedAt",
          },
          ExpressionAttributeValues: {
            ":repo": s(`${repo.owner}/${repo.repo}`.toLowerCase()),
            ":done": s("done"),
            ":failed": s("failed"),
          },
          ...(from ? { ExclusiveStartKey: from } : {}),
        }),
      );
      out.push(...(page.Items ?? []).flatMap((i) => toRecord(i) ?? []));
      from = page.LastEvaluatedKey;
    } while (from);
    return out;
  }

  async markCollected(id: string): Promise<void> {
    await this.change(jobKey(id), "SET #collectedAt = :at", { ":at": n(this.now().getTime()) });
  }

  async receive(): Promise<Delivery | null> {
    const out = await this.sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: this.config.queue_url,
        MaxNumberOfMessages: 1,
        WaitTimeSeconds: 20,
        VisibilityTimeout: RECEIVE_VISIBILITY_SECONDS,
      }),
    );
    const m = out.Messages?.[0];
    return m?.ReceiptHandle ? { body: m.Body ?? "", receipt: m.ReceiptHandle } : null;
  }

  async start(
    id: string,
    leaseSeconds: number,
  ): Promise<Awaited<ReturnType<WorkerQueue["start"]>>> {
    const at = this.now().getTime();
    const started = await this.change(
      jobKey(id),
      "SET #state = :running, #leaseUntil = :until ADD #attempts :one",
      {
        ":running": s("running"),
        ":queued": s("queued"),
        ":until": n(at + leaseSeconds * 1000),
        ":now": n(at),
        ":one": n(1),
      },
      "#state = :queued OR (#state = :running AND #leaseUntil < :now)",
    );
    const item = await this.read(jobKey(id));
    if (started) return { status: "started", attempts: Number(item?.attempts?.N ?? 1) };
    // No record: nobody waits for this result.
    return { status: item?.state?.S === "running" ? "taken" : "finished" };
  }

  private async setVisibility(receipt: string, seconds: number): Promise<void> {
    await this.sqs.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: this.config.queue_url,
        ReceiptHandle: receipt,
        VisibilityTimeout: seconds,
      }),
    );
  }

  async extend(id: string, receipt: string, leaseSeconds: number): Promise<void> {
    await this.setVisibility(receipt, leaseSeconds);
    await this.change(
      jobKey(id),
      "SET #leaseUntil = :until",
      { ":until": n(this.now().getTime() + leaseSeconds * 1000), ":running": s("running") },
      "#state = :running",
    );
  }

  async finish(id: string, outcome: { result: JobResult } | { error: string }): Promise<void> {
    if ("error" in outcome) {
      await this.change(
        jobKey(id),
        "SET #state = :state, #error = :error",
        {
          ":state": s("failed"),
          ":error": s(outcome.error.slice(0, 500) || "failed"),
          ":running": s("running"),
        },
        "#state = :running",
      );
      return;
    }
    const result = JSON.stringify(outcome.result);
    if (Buffer.byteLength(result) > MAX_RESULT_BYTES) {
      return this.finish(id, { error: "the result is too large to store" });
    }
    await this.change(
      jobKey(id),
      "SET #state = :state, #result = :result",
      { ":state": s("done"), ":result": s(result), ":running": s("running") },
      "#state = :running",
    );
  }

  private async release(id: string, uncount = false): Promise<void> {
    await this.change(
      jobKey(id),
      `SET #state = :queued REMOVE #leaseUntil${uncount ? " ADD #attempts :less" : ""}`,
      {
        ":queued": s("queued"),
        ":running": s("running"),
        ...(uncount ? { ":less": n(-1) } : {}),
      },
      "#state = :running",
    );
  }

  async retryLater(id: string, receipt: string, seconds: number): Promise<void> {
    await this.release(id);
    await this.setVisibility(receipt, seconds);
  }

  async putBack(job: Job, receipt: string, seconds: number): Promise<void> {
    // A new message, so that waiting does not use up the deliveries SQS allows.
    await this.release(job.id, true);
    await this.send(job, seconds);
    await this.remove(receipt);
  }

  async remove(receipt: string): Promise<void> {
    await this.sqs.send(
      new DeleteMessageCommand({ QueueUrl: this.config.queue_url, ReceiptHandle: receipt }),
    );
  }

  async heartbeat(paused?: string): Promise<void> {
    const at = n(this.now().getTime());
    if (paused) {
      await this.change(WORKER_KEY, "SET #seenAt = :at, #paused = :p", {
        ":at": at,
        ":p": s(paused.slice(0, 300)),
      });
    } else {
      await this.change(WORKER_KEY, "SET #seenAt = :at REMOVE #paused", { ":at": at });
    }
  }
}
