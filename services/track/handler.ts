import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

// New: event log table
const EVENTS_TABLE = process.env.EVENTS_TABLE!;

// CORS (dev default). Override in Lambda env as CORS_ORIGIN="https://your-domain.com"
const CORS_ORIGIN = process.env.CORS_ORIGIN || "http://localhost:3000";

type Variant = "A" | "B" | "C";
type EventName = "view_pricing" | "click_cta" | "start_checkout" | "purchase";

type TrackRequest = {
  experiment_id?: string;
  subject_id?: string;
  variant?: Variant | string;
  event_name?: EventName | string;
  ts?: string; // optional ISO timestamp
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

function toIsoNow() {
  return new Date().toISOString();
}

/**
 * sort_key format (stable + sortable):
 * ts#<iso>#subject#<subject_id>#<event_name>
 */
function makeSortKey(tsIso: string, subjectId: string, eventName: string) {
  return `ts#${tsIso}#subject#${subjectId}#${eventName}`;
}

function isVariant(v: any): v is Variant {
  return v === "A" || v === "B" || v === "C";
}

function isEventName(e: any): e is EventName {
  return (
    e === "view_pricing" ||
    e === "click_cta" ||
    e === "start_checkout" ||
    e === "purchase"
  );
}

export const handler = async (event: any) => {
  // ✅ CORS preflight (API Gateway REST proxy)
  if (event?.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers: corsHeaders(), body: "" };
  }

  try {
    const body: TrackRequest = event?.body ? JSON.parse(event.body) : {};

    const experiment_id = body.experiment_id?.trim();
    const subject_id = body.subject_id?.trim();
    const variantRaw = (body.variant ?? "").toString().trim();
    const eventNameRaw = (body.event_name ?? "").toString().trim();

    if (!experiment_id) return json(400, { error: "experiment_id required" });
    if (!subject_id) return json(400, { error: "subject_id required" });
    if (!variantRaw) return json(400, { error: "variant required" });
    if (!eventNameRaw) return json(400, { error: "event_name required" });

    // validate to keep event data clean
    if (!isVariant(variantRaw)) {
      return json(400, { error: "invalid variant", variant: variantRaw });
    }
    if (!isEventName(eventNameRaw)) {
      return json(400, {
        error: "invalid event_name",
        event_name: eventNameRaw,
      });
    }

    // Optional client-provided ts; fall back to server time (recommended)
    const ts = (body.ts && String(body.ts)) || toIsoNow();

    const sort_key = makeSortKey(ts, subject_id, eventNameRaw);

    await ddb.send(
      new PutCommand({
        TableName: EVENTS_TABLE,
        Item: {
          experiment_id,
          sort_key,
          subject_id,
          variant: variantRaw,
          event_name: eventNameRaw,
          ts,
        },
      })
    );

    return json(200, { ok: true });
  } catch (err: any) {
    console.error("track error:", err);
    return json(500, { error: "internal_error" });
  }
};
