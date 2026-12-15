import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { envSet } from "./env-set.js";
import { type Approval, needsApproval } from "./ops.js";
import { makeRedactor, readEnvValues, readJson, tail } from "./status.js";

/**
 * Create a Stripe product and price in TEST mode and write the price id to env.
 *
 * Test mode only, with no exception. A key is accepted when it is provably a
 * test key (sk_test_ or rk_test_). Anything else is refused before the first
 * network call: a live key, an unrecognised shape, and a missing key too, so
 * the check fails closed. Both places a key can come from are checked, the
 * project's env files and the process environment, and either one being live
 * refuses the call, so a live key cannot ride in beside a test one.
 */

const TEST_KEY = /^(sk|rk)_test_[A-Za-z0-9]+$/;
const PRICE_ENV = "STRIPE_PRICE_ID";
const PRICING_FILE = "shipkit.pricing.json";

export interface PricingInput {
  name?: string;
  /** Smallest currency unit, so 1900 is $19.00. */
  amount?: number;
  currency?: string;
  interval?: "month" | "year";
}

export interface StripeResult {
  ok: boolean;
  confirmRequired?: true;
  wouldDo?: string;
  planToken?: string;
  mode: "test" | null;
  productId: string | null;
  priceId: string | null;
  next: string;
}

type Fetch = typeof fetch;

/** Null when every key in play is a test key, else the reason to refuse. */
export function keyProblem(candidates: Array<string | undefined>): string | null {
  const keys = candidates.filter((k): k is string => !!k);
  if (keys.length === 0) {
    return "No STRIPE_SECRET_KEY is set. Ask the person for their Stripe TEST secret key (sk_test_...), then call env_set with name STRIPE_SECRET_KEY.";
  }
  if (keys.some((k) => !TEST_KEY.test(k))) {
    return "Refused: STRIPE_SECRET_KEY is not a Stripe test key (sk_test_ or rk_test_). This tool works in test mode only, and it will not use a live key or one it cannot identify. Nothing was sent to Stripe.";
  }
  return null;
}

function form(fields: Record<string, string | number | undefined>): string {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) body.set(k, String(v));
  return body.toString();
}

export function resolvePricing(cwd: string, input: PricingInput): { pricing: Required<Omit<PricingInput, "interval">> & { interval?: "month" | "year" } | null; problem?: string } {
  const file = existsSync(join(cwd, PRICING_FILE)) ? (readJson(join(cwd, PRICING_FILE)) as PricingInput | null) : null;
  const merged = { ...(file ?? {}), ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) } as PricingInput;
  const { name, amount, currency, interval } = merged;
  if (!name || typeof amount !== "number" || !Number.isInteger(amount) || amount <= 0 || !currency || !/^[a-zA-Z]{3}$/.test(currency)) {
    return {
      pricing: null,
      problem: `Need name, amount (whole number in the smallest currency unit, so 1900 is $19.00) and currency (three letters). Pass them, or put them in ${PRICING_FILE}.`,
    };
  }
  if (interval !== undefined && interval !== "month" && interval !== "year") {
    return { pricing: null, problem: "interval must be month or year, or unset for a one-time price." };
  }
  return { pricing: { name, amount, currency: currency.toLowerCase(), interval } };
}

export async function stripeSetup(
  cwd: string,
  input: PricingInput,
  approval: Approval = {},
  fetchImpl: Fetch = fetch
): Promise<StripeResult> {
  const none = { mode: null, productId: null, priceId: null };
  // Before anything else, and before any network call.
  const key = readEnvValues(cwd).STRIPE_SECRET_KEY;
  const problem = keyProblem([key, process.env.STRIPE_SECRET_KEY]);
  if (problem) return { ...none, ok: false, next: problem };
  if (!key) {
    return {
      ...none,
      ok: false,
      next: "STRIPE_SECRET_KEY is only in the process environment, not the project's env files. Call env_set with name STRIPE_SECRET_KEY so the project has it too.",
    };
  }

  const { pricing, problem: bad } = resolvePricing(cwd, input);
  if (!pricing) return { ...none, ok: false, next: bad ?? "Invalid pricing." };

  const price = `${(pricing.amount / 100).toFixed(2)} ${pricing.currency.toUpperCase()}${pricing.interval ? ` per ${pricing.interval}` : ""}`;
  const wouldDo = `Create a Stripe product "${pricing.name}" and a ${price} price in TEST mode with the key in STRIPE_SECRET_KEY, then write the price id to ${PRICE_ENV} in .env.local. No real money moves in test mode.`;
  const plan = ["stripe_setup", JSON.stringify(pricing)];
  const no = await needsApproval(cwd, "stripe_setup", plan, wouldDo, approval, "Nothing was created.");
  if (no) return { ...none, ok: false, wouldDo, ...no };

  const redact = makeRedactor(cwd);
  const idem = createHash("sha256").update(JSON.stringify(pricing)).digest("hex").slice(0, 32);
  const call = async (path: string, fields: Record<string, string | number | undefined>, suffix: string) => {
    const res = await fetchImpl(`https://api.stripe.com/v1/${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "Idempotency-Key": `shipkit-${idem}-${suffix}`,
      },
      body: form(fields),
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await res.json().catch(() => ({}))) as { id?: string; livemode?: boolean; error?: { message?: string } };
    return { res, body };
  };
  const failed = (what: string, message: string | undefined, productId: string | null): StripeResult => ({
    ...none,
    ok: false,
    productId,
    next: `Stripe refused to ${what}: ${tail(message ?? "no reason given", redact, 3)}`,
  });

  try {
    const product = await call("products", { name: pricing.name }, "product");
    if (!product.res.ok || !product.body.id) return failed("create the product", product.body.error?.message, null);
    // Belt and braces: the key said test, and Stripe has the last word.
    if (product.body.livemode !== false) {
      return failed("confirm test mode, so it stopped", "the response was not marked test mode", product.body.id);
    }
    const created = await call(
      "prices",
      {
        product: product.body.id,
        unit_amount: pricing.amount,
        currency: pricing.currency,
        "recurring[interval]": pricing.interval,
      },
      "price"
    );
    if (!created.res.ok || !created.body.id) return failed("create the price", created.body.error?.message, product.body.id);
    if (created.body.livemode !== false) {
      return failed("confirm test mode, so it stopped", "the response was not marked test mode", product.body.id);
    }
    const written = await envSet(cwd, PRICE_ENV, created.body.id);
    return {
      ok: written.ok,
      mode: "test",
      productId: product.body.id,
      priceId: created.body.id,
      next: written.ok
        ? `Test product and price created. ${PRICE_ENV} is set in .env.local, so call deploy to push it to production.`
        : `The price was created (${created.body.id}) but ${PRICE_ENV} was not written: ${written.next}`,
    };
  } catch (err) {
    return failed("finish", err instanceof Error ? err.message : undefined, null);
  }
}
