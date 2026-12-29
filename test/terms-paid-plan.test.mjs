import assert from "node:assert/strict";
import test from "node:test";

import { sitePage } from "../remote/site-pages.mjs";

function paidSection() {
  const terms = sitePage("/terms");
  assert.equal(typeof terms, "string");
  const start = terms.indexOf('<h2 id="paid">');
  assert.ok(start >= 0, "paid plan section exists on /terms");
  // The final paragraph before the footer is the general contact line.
  const footer = terms.indexOf("<footer", start);
  assert.ok(footer > start);
  const next = terms.indexOf("<h2", start + 1);
  const end = next >= 0 && next < footer ? next : terms.indexOf("<p>Questions:", start);
  assert.ok(end > start, "paid plan section has an end");
  const html = terms.slice(start, end);
  const text = html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  return { html, text };
}

const clauses = [
  ["age and authorization", /Buyers must be 18 or older and authorized to buy for their organization\./],
  ["business use", /This plan is for business use\./],
  ["monthly renewal", /The subscription renews monthly until canceled\./],
  ["effect of canceling", /Canceling stops the next charge\./],
  ["limitation of liability", /NodeWright LLC's total liability for this paid plan is capped at the fees paid for this plan in the 12 months before the claim\./],
  ["Colorado governing law", /This paid plan is governed by the laws of the State of Colorado, where NodeWright LLC is registered, and disputes about it will be heard in the state or federal courts in Colorado\./],
  ["Colorado venue", /disputes about it will be heard in the state or federal courts in Colorado\./],
  ["non-refundable payments", /Payments are non-refundable, except for charges made in error or where the law requires a refund\./],
  ["billing error request", /If you think a charge was made in error, you can send a refund request to support@nodewright\.com within 7 days of the charge, and we will review it\./],
];

for (const [name, pattern] of clauses) {
  test(`paid plan terms include ${name}`, () => {
    assert.match(paidSection().text, pattern);
  });
}

test("paid plan terms keep the email route for canceling and refund requests", () => {
  const { html, text } = paidSection();
  const mail = '<a href="mailto:support@nodewright.com">support@nodewright.com</a>';
  assert.ok(html.includes("To cancel, email " + mail + " or use the "));
  assert.ok(html.includes("you can send a refund request to " + mail));
  assert.match(text, /You can cancel anytime\./);
  assert.doesNotMatch(text, /full refund|guarantee|we will refund|will receive a refund/i);
  assert.doesNotMatch(html, /TODO/);
});

test("paid plan terms link to the Stripe customer portal next to the email route", () => {
  const { html } = paidSection();
  const paragraphs = html.match(/<p>[\s\S]*?<\/p>/g) || [];
  const cancel = paragraphs.find((p) => p.includes("To cancel, email"));
  assert.ok(cancel);
  assert.ok(cancel.includes('<a href="mailto:support@nodewright.com">support@nodewright.com</a>'));
  assert.ok(cancel.includes('<a href="https://billing.stripe.com/p/login/7sY8wO59H4DQc5dekxf7i00">Stripe customer portal</a>'));
});

test("Colorado appears only in the separate governing law clause", () => {
  const without = sitePage("/terms");
  const { html } = paidSection();
  const paragraphs = html.match(/<p>[\s\S]*?<\/p>/g) || [];
  const legal = paragraphs.find((p) => p.includes("is governed by"));
  assert.ok(legal);
  assert.equal((legal.match(/\./g) || []).length, 1);
  assert.doesNotMatch(without.replace(legal, ""), /Colorado/i);
});

test("paid plan governing law and venue are in a separate paragraph", () => {
  const paragraphs = paidSection().html.match(/<p>[\s\S]*?<\/p>/g) || [];
  const legal = paragraphs.filter((p) => /Colorado/.test(p));
  assert.equal(legal.length, 1);
  assert.equal(
    legal[0],
    "<p>This paid plan is governed by the laws of the State of Colorado, where NodeWright LLC is registered, and disputes about it will be heard in the state or federal courts in Colorado.</p>",
  );
});

test("paid plan terms clarify precedence over the main studio terms", () => {
  const { html, text } = paidSection();
  assert.ok(html.includes('<a href="https://nodewright.com/terms">NodeWright LLC main terms</a>'));
  assert.match(text, /If they differ, this paid plan section controls for this plan\./);
});

test("paid plan terms have no em or en dashes", () => {
  const { html, text } = paidSection();
  const decoded = html
    .replace(/&#(?:x([0-9a-f]+)|(\d+));?/gi, (_, hex, dec) => String.fromCodePoint(parseInt(hex || dec, hex ? 16 : 10)))
    .replace(/&(?:mdash|ndash);/gi, "\u2014");
  assert.doesNotMatch(decoded, /[\u2013\u2014]/);
  assert.doesNotMatch(text, /[\u2013\u2014]/);
});
