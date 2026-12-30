import { App } from "aws-cdk-lib";
import { ReviewQueueStack } from "./stack.js";

const app = new App();
const text = (name: string): string | undefined => {
  const value: unknown = app.node.tryGetContext(name);
  return typeof value === "string" && value ? value : undefined;
};

const subjects = (text("subjects") ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const oidcProviderArn = text("oidcProviderArn");

new ReviewQueueStack(app, text("stackName") ?? "review-orchestrator-queue", {
  subjects,
  ...(oidcProviderArn ? { oidcProviderArn } : {}),
});
