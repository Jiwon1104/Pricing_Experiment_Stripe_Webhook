import Stripe from "stripe";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

const CORS_ORIGIN = process.env.CORS_ORIGIN || "http://localhost:3000";
const PRICE_A = process.env.PRICE_A!;
const PRICE_B = process.env.PRICE_B!;
const PRICE_C = process.env.PRICE_C!;
const APP_BASE_URL = process.env.APP_BASE_URL || "http://localhost:3000";

function corsHeaders() {
  return {
    "content-type": "application/json",
    "Access-Control-Allow-Origin": CORS_ORIGIN,
    "Access-Control-Allow-Headers": "Content-Type,Authorization",
    "Access-Control-Allow-Methods": "OPTIONS,GET,POST",
  };
}

function json(statusCode: number, body: any) {
  return { statusCode, headers: corsHeaders(), body: JSON.stringify(body) };
}

function pickPriceId(variant: "A" | "B" | "C") {
  if (variant === "A") return PRICE_A;
  if (variant === "B") return PRICE_B;
  return PRICE_C;
}

export const handler = async (event: any) => {
  if (event?.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers: corsHeaders(), body: "" };
  }

  try {
    const body = event?.body ? JSON.parse(event.body) : {};
    const experiment_id = (body.experiment_id || "").toString().trim();
    const subject_id = (body.subject_id || "").toString().trim();
    const variantRaw = (body.variant || "").toString().trim(); // expected: A | B | C

    if (!experiment_id) return json(400, { error: "experiment_id required" });
    if (!subject_id) return json(400, { error: "subject_id required" });
    if (!variantRaw) return json(400, { error: "variant required" });

    if (variantRaw !== "A" && variantRaw !== "B" && variantRaw !== "C") {
      return json(400, { error: "variant must be A, B, or C" });
    }

    const variant = variantRaw as "A" | "B" | "C";
    const priceId = pickPriceId(variant);

    // The key is embedding the experiment identifiers in metadata.
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${APP_BASE_URL}/pricing?success=1&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${APP_BASE_URL}/pricing?canceled=1`,

      // 디버깅/추적용 (선택)
      client_reference_id: subject_id,

      // ✅ session metadata
      metadata: {
        experiment_id,
        subject_id,
        variant,
      },

      // ✅ subscription
      subscription_data: {
        metadata: {
          experiment_id,
          subject_id,
          variant,
        },
      },
    });

    return json(200, { url: session.url });
  } catch (err: any) {
    console.error("checkout error:", err);
    return json(500, { error: "internal_error" });
  }
};
