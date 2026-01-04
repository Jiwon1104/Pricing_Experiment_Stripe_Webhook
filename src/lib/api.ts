const BASE = process.env.NEXT_PUBLIC_API_BASE_URL!;

export async function decide(): Promise<{ variant_id: "A" | "B" }> {
  const res = await fetch(`${BASE}/decide`, { method: "POST" });
  if (!res.ok) throw new Error("decide failed");
  return res.json();
}

export async function trackConversion(variant_id: "A" | "B") {
  const res = await fetch(`${BASE}/track/conversion`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ variant_id }),
  });
  if (!res.ok) throw new Error("conversion failed");
  return res.json();
}
