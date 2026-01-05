# Pricing_Experiment_Stripe_Webhook
# Pricing Experiment Platform (Stripe Webhook Idempotency on AWS)

Serverless pricing A/B/C experiment MVP that routes users to a variant, starts a Stripe subscription checkout, and records purchases via a **Stripe webhook with event-level idempotency** (dedupe by `stripeEvent.id`).

---

## What is this?

A minimal end-to-end system to run a pricing experiment:
- Assign each user to a pricing variant (A/B/C) with sticky assignment
- Track key funnel events (view → click → checkout start)
- Create Stripe Checkout (subscription)
- Confirm purchase only via **Stripe webhook (`invoice.paid`)**
- Prevent duplicate processing using **ProcessedEvents idempotency lock**

---

## Architecture

```text
Browser (Next.js)
  ├─ POST /decide  ───────────────▶ API Gateway ─▶ Decide Lambda ─▶ DynamoDB: Assignments
  ├─ POST /track   ───────────────▶ API Gateway ─▶ Track Lambda  ─▶ DynamoDB: Events
  └─ POST /checkout ──────────────▶ API Gateway ─▶ Checkout Lambda ─▶ Stripe Checkout

Stripe
  └─ invoice.paid webhook ───────▶ API Gateway ─▶ Webhook Lambda
                                     ├─ DynamoDB: ProcessedEvents (idempotency lock by stripeEvent.id, TTL)
                                     └─ DynamoDB: Purchases
``` 


## Key highlights
``` text
	•	Stripe webhook correctness: purchase is recorded only when invoice.paid arrives (server-to-server confirmation).
	•	Idempotency (event-level dedupe): webhook retries are safe using stripeEvent.id stored in ProcessedEvents with TTL.
	•	Serverless AWS stack: API Gateway + Lambda + DynamoDB provisioned via CDK.
``` 

## Idempotency demo (3 steps)
``` text
	1.	First delivery of the same Stripe event
→ Response: {"received": true, "saved": true, "deduped": false}
→ DynamoDB: ProcessedEvents + Purchases both written once

	2.	Resend the same event from Stripe Dashboard
→ Response: {"received": true, "deduped": true}
→ DynamoDB: no new purchase row, ProcessedEvents prevents re-processing

	3.	Verify in CloudWatch logs
→ WEBHOOK_RECEIVED { type: 'invoice.paid', stripe_event_id: 'evt_...' }
```


## Tech stack
``` text
	•	AWS: CDK, API Gateway, Lambda (Node.js 20), DynamoDB, CloudWatch
	•	Payments: Stripe Checkout (subscription) + Stripe Webhook (invoice.paid)
	•	Frontend: Next.js / React
```


