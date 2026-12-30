import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as iam from "aws-cdk-lib/aws-iam";
import * as sqs from "aws-cdk-lib/aws-sqs";
import type { Construct } from "constructs";

const GITHUB = "token.actions.githubusercontent.com";

export interface ReviewQueueProps extends StackProps {
  /**
   * OIDC subjects of the workflow runs that may ask for reviews, for example
   * `repo:<owner>/<repo>:environment:review-orchestrator`. No wildcards.
   */
  subjects: string[];
  /** The account's provider for GitHub, if it has one: an account can have only one. */
  oidcProviderArn?: string;
}

/**
 * What `via: queue` needs: the queue, the table with the state of the jobs, a role for
 * GitHub Actions and a user for the worker. Neither identity can do what the other does.
 */
export class ReviewQueueStack extends Stack {
  constructor(scope: Construct, id: string, props: ReviewQueueProps) {
    super(scope, id, props);
    if (props.subjects.length === 0) {
      throw new Error(
        "no subjects: pass -c subjects=repo:<owner>/<repo>:environment:review-orchestrator",
      );
    }
    for (const s of props.subjects) {
      if (!/^repo:[^:*?]+\/[^:*?]+:environment:[^:*?]+$/.test(s)) {
        throw new Error(`subject "${s}" must name one repository and one environment`);
      }
    }

    // The worker gives up on a job after three attempts by itself. Only jobs that make it
    // stop, or that it cannot read, end up here.
    const dead = new sqs.Queue(this, "DeadJobs", {
      retentionPeriod: Duration.days(14),
      enforceSSL: true,
    });
    const jobs = new sqs.Queue(this, "Jobs", {
      // As long as SQS allows: the worker may be off for days.
      retentionPeriod: Duration.days(14),
      receiveMessageWaitTime: Duration.seconds(20),
      visibilityTimeout: Duration.minutes(15),
      deadLetterQueue: { queue: dead, maxReceiveCount: 6 },
      enforceSSL: true,
    });
    const table = new dynamodb.Table(this, "JobState", {
      partitionKey: { name: "id", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: "expiresAt",
      // Reviews are on the pull requests; this only holds jobs in progress.
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const provider = props.oidcProviderArn
      ? iam.OpenIdConnectProvider.fromOpenIdConnectProviderArn(
          this,
          "GitHub",
          props.oidcProviderArn,
        )
      : new iam.OidcProviderNative(this, "GitHub", {
          url: `https://${GITHUB}`,
          clientIds: ["sts.amazonaws.com"],
        });
    const actions = new iam.Role(this, "ActionsRole", {
      description: "review-orchestrator in GitHub Actions: queues jobs and reads results",
      maxSessionDuration: Duration.hours(1),
      assumedBy: new iam.WebIdentityPrincipal(provider.openIdConnectProviderArn, {
        StringEquals: {
          [`${GITHUB}:aud`]: "sts.amazonaws.com",
          [`${GITHUB}:sub`]: props.subjects,
        },
      }),
    });
    jobs.grant(actions, "sqs:SendMessage");
    table.grant(
      actions,
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:Scan",
    );

    // No access key here: it would end up in the stack's state. Create it by hand.
    const worker = new iam.User(this, "Worker");
    jobs.grant(
      worker,
      "sqs:ReceiveMessage",
      "sqs:DeleteMessage",
      "sqs:ChangeMessageVisibility",
      // To put a job back while the plan's limit is used up.
      "sqs:SendMessage",
    );
    // Only the jobs and its own sign of life (the keys are in src/queue/aws.ts). What the
    // runs note about posting a review counts as true, so the worker must not write it.
    worker.addToPolicy(
      new iam.PolicyStatement({
        actions: ["dynamodb:GetItem", "dynamodb:UpdateItem"],
        resources: [table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["worker", "job#*"] },
          Null: { "dynamodb:LeadingKeys": "false" },
        },
      }),
    );

    new CfnOutput(this, "QueueUrl", { value: jobs.queueUrl });
    new CfnOutput(this, "TableName", { value: table.tableName });
    new CfnOutput(this, "ActionsRoleArn", { value: actions.roleArn });
    new CfnOutput(this, "WorkerUserName", { value: worker.userName });
  }
}
