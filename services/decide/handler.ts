import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import { randomUUID } from "crypto";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const EXPERIMENTS_TABLE = process.env.EXPERIMENTS_TABLE!;
const ASSIGNMENTS_TABLE = process.env.ASSIGNMENTS_TABLE!;

// CORS (dev default: localhost). You can override in Lambda env as CORS_ORIGIN="https://your-domain.com"
const CORS_ORIGIN = process.env.CORS_ORIGIN || "http://localhost:3000";

type DecideRequest = {
  experiment_id?: string;
  subject_id?: string; // 없으면 생성
};

function corsHeaders() {
  return {
    "content-type": "application/json",
    "Access-Control-Allow-Origin": CORS_ORIGIN,
    "Access-Control-Allow-Headers": "Content-Type,Authorization",
    "Access-Control-Allow-Methods": "OPTIONS,GET,POST",
  };
}

function json(statusCode: number, body: any) {
  return {
    statusCode,
    headers: corsHeaders(),
    body: JSON.stringify(body),
  };
}

/**
 * Basic assignment logic for pricing experiments (MVP)
 * - Uniform random assignment across A / B / C
 * - Can be extended later to weighted traffic splits
 *   (e.g. A 50%, B 25%, C 25%)
 */
function pickVariant(): "A" | "B" | "C" {
  const r = Math.random();
  if (r < 1 / 3) return "A";
  if (r < 2 / 3) return "B";
  return "C";
}

export const handler = async (event: any) => {
  // CORS preflight (REST API proxy)
  if (event?.httpMethod === "OPTIONS") {
    return {
      statusCode: 200,
      headers: corsHeaders(),
      body: "",
    };
  }

  try {
    const rawBody = event?.body ? JSON.parse(event.body) : {};
    const req: DecideRequest = rawBody;

    const experiment_id = req.experiment_id?.trim();
    const subject_id = (req.subject_id?.trim() || randomUUID()).toString();

    if (!experiment_id) {
      return json(400, { error: "experiment_id is required" });
    }

    // 1) Verify the experiment exists and is running (core of a pricing experiment system)
    const expRes = await ddb.send(
      new GetCommand({
        TableName: EXPERIMENTS_TABLE,
        Key: { experiment_id },
      })
    );

    if (!expRes.Item) {
      return json(404, { error: "experiment not found", experiment_id });
    }

    const status = String(expRes.Item.status ?? "paused");
    if (status !== "running") {
      return json(409, {
        error: "experiment not running",
        experiment_id,
        status,
      });
    }

    // 2) If an assignment already exists, return it as-is (sticky assignment)
    const existing = await ddb.send(
      new GetCommand({
        TableName: ASSIGNMENTS_TABLE,
        Key: { subject_id, experiment_id },
      })
    );

    if (existing.Item?.variant) {
      return json(200, {
        experiment_id,
        subject_id,
        variant: existing.Item.variant,
        assigned: false, // Assignment already existed
      });
    }

    // 3) Otherwise, create a new assignment and persist it
    const variant = pickVariant();
    const assigned_at = new Date().toISOString();

    await ddb.send(
      new PutCommand({
        TableName: ASSIGNMENTS_TABLE,
        Item: {
          subject_id,
          experiment_id,
          variant,
          assigned_at,
        },
        // Concurrency-safe: if someone else created it first, the Put fails
        ConditionExpression:
          "attribute_not_exists(subject_id) AND attribute_not_exists(experiment_id)",
      })
    );

    return json(200, {
      experiment_id,
      subject_id,
      variant,
      assigned: true, // Created a new assignment
    });
  } catch (err: any) {
    // The Put might have failed due to a race, so in that case, read again and return it
    try {
      const rawBody = event?.body ? JSON.parse(event.body) : {};
      const experiment_id = rawBody?.experiment_id?.trim();
      const subject_id = rawBody?.subject_id?.trim();

      if (experiment_id && subject_id) {
        const existing = await ddb.send(
          new GetCommand({
            TableName: ASSIGNMENTS_TABLE,
            Key: { subject_id, experiment_id },
          })
        );
        if (existing.Item?.variant) {
          return json(200, {
            experiment_id,
            subject_id,
            variant: existing.Item.variant,
            assigned: false,
          });
        }
      }
    } catch (_) {
      // ignore
    }

    console.error("decide error:", err);
    return json(500, { error: "internal_error" });
  }
};
