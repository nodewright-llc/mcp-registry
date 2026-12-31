// Mocked Stripe reads for the Team Drift Alerts tests. No network. All values
// are made up. Not a test file.

const list = (data) => Response.json({ object: "list", data, has_more: false });

// Answers the reads that a claim makes about a clean payment: one paid invoice,
// one charge, no refund, no dispute. Returns null for any other URL.
export function cleanPayment(url) {
  const u = new URL(String(url));
  const path = u.pathname.replace("/v1/", "");
  if (path === "invoices") {
    return list([{ id: "in_clean", object: "invoice", amount_paid: 4900, parent: { subscription_details: { subscription: u.searchParams.get("subscription") } } }]);
  }
  if (path === "invoice_payments") {
    return list([{ id: "inpay_clean", object: "invoice_payment", invoice: "in_clean", status: "paid", payment: { type: "payment_intent", payment_intent: "pi_clean" } }]);
  }
  if (path === "charges") return list([{ id: "ch_clean", object: "charge", payment_intent: "pi_clean", status: "succeeded", refunded: false }]);
  if (path === "disputes") return list([]);
  return null;
}

// Wraps a mock so that it only sees the reads cleanPayment does not answer.
export const withCleanPayment = (fetchImpl) => async (url, init) => cleanPayment(url) ?? fetchImpl(url, init);
