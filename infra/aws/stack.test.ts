import assert from "node:assert/strict";
import { test } from "node:test";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { ReviewQueueStack } from "./stack.js";

const SUBJECT = "repo:acme/app:environment:review-orchestrator";
const template = (props: { subjects: string[]; oidcProviderArn?: string }) =>
  Template.fromStack(new ReviewQueueStack(new App(), "t", props));

/** Actions of the policies attached to a role or a user. */
function actionsOf(t: Template, attachedTo: "Roles" | "Users"): string[] {
  return Object.values(t.findResources("AWS::IAM::Policy"))
    .filter((p) => p.Properties[attachedTo])
    .flatMap((p) => p.Properties.PolicyDocument.Statement)
    .flatMap((s: { Action: string | string[] }) => s.Action)
    .toSorted();
}

// Protects: only the named environment of the named repository can ask for reviews.
test("the role trusts the given subjects only", () => {
  template({ subjects: [SUBJECT] }).hasResourceProperties("AWS::IAM::Role", {
    AssumeRolePolicyDocument: {
      Statement: [
        Match.objectLike({
          Action: "sts:AssumeRoleWithWebIdentity",
          Condition: {
            StringEquals: {
              "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
              "token.actions.githubusercontent.com:sub": [SUBJECT],
            },
          },
        }),
      ],
    },
  });
});

test("a subject that is missing or too wide is refused", () => {
  assert.throws(() => template({ subjects: [] }), /no subjects/);
  for (const s of ["repo:acme/*:environment:x", "repo:acme/app:*", "repo:acme/app:pull_request"]) {
    assert.throws(() => template({ subjects: [s] }), /must name one repository/);
  }
});

// Protects: a stolen worker key can neither delete records nor reach anything else.
test("each identity has only the actions it uses", () => {
  const t = template({ subjects: [SUBJECT] });
  assert.deepEqual(actionsOf(t, "Roles"), [
    "dynamodb:GetItem",
    "dynamodb:PutItem",
    "dynamodb:Scan",
    "dynamodb:UpdateItem",
    "sqs:SendMessage",
  ]);
  assert.deepEqual(actionsOf(t, "Users"), [
    "dynamodb:GetItem",
    "dynamodb:UpdateItem",
    "sqs:ChangeMessageVisibility",
    "sqs:DeleteMessage",
    "sqs:ReceiveMessage",
    "sqs:SendMessage",
  ]);
  t.resourceCountIs("AWS::IAM::AccessKey", 0);
});

// Protects: a stolen worker key cannot write that a review was posted and approved.
test("the worker reaches only the jobs and its own sign of life in the table", () => {
  const statements = Object.values(
    template({ subjects: [SUBJECT] }).findResources("AWS::IAM::Policy"),
  )
    .filter((p) => p.Properties.Users)
    .flatMap((p) => p.Properties.PolicyDocument.Statement)
    .filter((s: { Action: string | string[] }) => [s.Action].flat()[0]?.startsWith("dynamodb:"));
  assert.equal(statements.length, 1);
  assert.deepEqual(statements[0].Condition, {
    "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["worker", "job#*"] },
    Null: { "dynamodb:LeadingKeys": "false" },
  });
});

test("an existing provider for GitHub is used instead of a second one", () => {
  const arn = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com";
  const own = template({ subjects: [SUBJECT] });
  own.resourceCountIs("AWS::IAM::OIDCProvider", 1);
  template({ subjects: [SUBJECT], oidcProviderArn: arn }).resourceCountIs(
    "AWS::IAM::OIDCProvider",
    0,
  );
});
