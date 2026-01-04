import Stripe from "stripe";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const PURCHASES_TABLE = process.env.PURCHASES_TABLE!;
const PROCESSED_EVENTS_TABLE = process.env.PROCESSED_EVENTS_TABLE!;
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET!;

function json(statusCode: number, body: any) {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

/**
 * Stripe header keys can come in different cases, so we look it up safely.
 */
function getStripeSignature(headers: Record<string, any> | undefined) {
  if (!headers) return "";
  // In API Gateway / Lambda proxy, header keys are often normalized to lowercase.
  return (
    headers["stripe-signature"] ||
    headers["Stripe-Signature"] ||
    headers["STRIPE-SIGNATURE"] ||
    ""
  );
}

/**
 * In subscription mode, the invoice may not contain metadata.
 * So we resolve metadata in the following priority order:
 * 1) invoice.metadata
 * 2) invoice.lines.data[0].metadata (if present)
 * 3) invoice.subscription -> subscriptions.retrieve() -> subscription.metadata
 */
async function resolveExperimentMeta(invoice: Stripe.Invoice) {
  const fromInvoice = invoice.metadata || {};
  if (
    fromInvoice.experiment_id &&
    fromInvoice.subject_id &&
    fromInvoice.variant
  ) {
    return {
      experiment_id: String(fromInvoice.experiment_id),
      subject_id: String(fromInvoice.subject_id),
      variant: String(fromInvoice.variant),
      source: "invoice.metadata",
    };
  }

  const fromLine = invoice.lines?.data?.[0]?.metadata || {};
  if (fromLine.experiment_id && fromLine.subject_id && fromLine.variant) {
    return {
      experiment_id: String(fromLine.experiment_id),
      subject_id: String(fromLine.subject_id),
      variant: String(fromLine.variant),
      source: "invoice.lines.data[0].metadata",
    };
  }

  // `invoice.subscription` may be missing from Stripe's TypeScript typings depending on the SDK version.
  // The value exists at runtime, so we access it safely via `any`.
  const subAny = (invoice as any).subscription;
  const subId = typeof subAny === "string" ? subAny : subAny?.id;

  if (subId) {
    const sub = await stripe.subscriptions.retrieve(String(subId));
    const m = sub.metadata || {};
    if (m.experiment_id && m.subject_id && m.variant) {
      return {
        experiment_id: String(m.experiment_id),
        subject_id: String(m.subject_id),
        variant: String(m.variant),
        source: "subscription.metadata",
      };
    }
  }

  return {
    experiment_id: "",
    subject_id: "",
    variant: "",
    source: "",
  };
}

/**
 * Canonical idempotency pattern:
 * Stripe delivers events with at-least-once semantics, so the same event
 * can be retried and delivered multiple times.
 *
 * We first record the event ID (`stripeEvent.id`) in a "processed events" table.
 * If the same event is received again, we skip re-running the business logic.
 *
 * - First-time event: Put succeeds → continue processing
 * - Already processed event: ConditionalCheckFailedException → duplicate, return 200 immediately
 */
async function acquireIdempotencyLock(params: {
  stripe_event_id: string;
  type: string;
  invoice_id?: string;
}) {
  // DynamoDB TTL uses epoch time in seconds.
  const nowSec = Math.floor(Date.now() / 1000);
  const ttl = nowSec + 60 * 60 * 24 * 30; // 30일 후 자동 삭제

  await ddb.send(
    new PutCommand({
      TableName: PROCESSED_EVENTS_TABLE,
      Item: {
        stripe_event_id: params.stripe_event_id,
        type: params.type,
        invoice_id: params.invoice_id || "",
        created_at: nowSec,
        ttl,
      },
      ConditionExpression: "attribute_not_exists(stripe_event_id)",
    })
  );
}

export const handler = async (event: any) => {
  try {
    // 1) Retrieve the raw request body (required for Stripe signature verification)
    const rawBody = event.isBase64Encoded
      ? Buffer.from(event.body || "", "base64").toString("utf8")
      : event.body || "";

    const signature = getStripeSignature(event.headers);
    if (!signature) return json(400, { error: "missing stripe-signature" });

    // 2) Verify the Stripe signature
    const stripeEvent = stripe.webhooks.constructEvent(
      rawBody,
      signature,
      STRIPE_WEBHOOK_SECRET
    );

    // Idempotency check log (for CloudWatch)
    console.log("WEBHOOK_RECEIVED", {
      type: stripeEvent.type,
      stripe_event_id: stripeEvent.id,
    });

    // ✅ 3) Subscription payment confirmation event: invoice.paid
    if (stripeEvent.type !== "invoice.paid") {
      return json(200, { received: true, ignored: stripeEvent.type });
    }

    const invoice = stripeEvent.data.object as Stripe.Invoice;
    const stripe_event_id = stripeEvent.id;
    const invoice_id = invoice.id;

    // 3-0) Acquire the idempotency lock first (exit early if this is a duplicate webhook)
    try {
      await acquireIdempotencyLock({
        stripe_event_id,
        type: stripeEvent.type,
        invoice_id,
      });
    } catch (err: any) {
      if (err?.name === "ConditionalCheckFailedException") {
        // Already processed event → duplicate webhook
        return json(200, { received: true, deduped: true });
      }
      throw err;
    }

    // 3-1) Resolve metadata from invoice → (fallback) subscription
    const meta = await resolveExperimentMeta(invoice);
    const experiment_id = meta.experiment_id;
    const subject_id = meta.subject_id;
    const variant = meta.variant;

    const amount = invoice.amount_paid; // 보통 cents
    const currency = invoice.currency;
    const ts = Date.now();

    // ⚠️ If metadata is missing, returning 400 would cause Stripe to keep retrying.
    // Even if we cannot save experiment data, we return 200 and log the issue
    // to keep the system stable.
    if (!experiment_id || !subject_id || !variant) {
      console.warn("missing metadata", {
        invoice_id,
        subscription: (() => {
          const subAny = (invoice as any).subscription;
          return typeof subAny === "string" ? subAny : subAny?.id;
        })(),
      });
      return json(200, {
        received: true,
        saved: false,
        deduped: false,
        stripe_event_id,
        reason: "missing_metadata",
      });
    }

    // 4) Persist the purchase record in the Purchases table
    // Idempotency is already guaranteed by the ProcessedEvents (event ID lock).
    await ddb.send(
      new PutCommand({
        TableName: PURCHASES_TABLE,
        Item: {
          experiment_id,
          sort_key: `ts#${ts}#invoice#${invoice_id}`,
          subject_id,
          variant,
          amount,
          currency,
          stripe_invoice_id: invoice_id,
          stripe_event_id,
          stripe_subscription_id: (() => {
            const subAny = (invoice as any).subscription;
            return typeof subAny === "string" ? subAny : subAny?.id || "";
          })(),
          meta_source: meta.source,
          ts,
        },
      })
    );

    return json(200, {
      received: true,
      saved: true,
      deduped: false,
      stripe_event_id,
      meta_source: meta.source,
    });
  } catch (err: any) {
    console.error("webhook error:", err);
    // For signature verification failures, returning 400 is correct
    // so that Stripe retries the webhook.
    return json(400, { error: "webhook_error" });
  }
};
