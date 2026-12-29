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

const CAP = "For paid plans, NodeWright LLC's total liability is limited to the fees you paid in the 12 months before the claim.";
const LAW = "This paid plan is governed by the laws of the State of Colorado, where NodeWright LLC is registered.";
const MAIL = '<a href="mailto:support@nodewright.com">support@nodewright.com</a>';
const PORTAL = '<a href="https://billing.stripe.com/p/login/7sY8wO59H4DQc5dekxf7i00">Stripe customer portal</a>';

const clauses = [
  ["age and authorization", "Buyers must be 18 or older and authorized to buy for their organization."],
  ["business use", "This plan is for business use."],
  ["monthly renewal", "The subscription renews monthly until canceled."],
  ["effect of canceling", "Canceling stops the next charge."],
  ["limitation of liability", CAP],
  ["Colorado governing law", LAW],
];

for (const [name, clause] of clauses) {
  test("paid plan terms include " + name, () => {
    assert.ok(paidSection().text.includes(clause), clause);
  });
}

test("paid plan terms keep the email route for canceling and refund requests", () => {
  const { html, text } = paidSection();
  assert.ok(html.includes("To cancel or ask for a refund, email " + MAIL + "."));
  assert.ok(text.includes("To cancel or ask for a refund, email support@nodewright.com."));
  assert.match(text, /You can cancel anytime\./);
  assert.doesNotMatch(text, /full refund|guarantee|we will refund|will receive a refund/i);
  assert.doesNotMatch(html, /TODO/);
});

test("paid plan terms link to the Stripe customer portal next to the email route", () => {
  const { html } = paidSection();
  const paragraphs = html.match(/<p>[\s\S]*?<\/p>/g) || [];
  const cancel = paragraphs.find((p) => p.includes("To cancel or ask for a refund, email"));
  assert.ok(cancel);
  assert.ok(cancel.includes("To cancel or ask for a refund, email " + MAIL + ". You can also cancel in the " + PORTAL + "."));
});

test("paid plan governing law is in a separate paragraph", () => {
  const { html } = paidSection();
  const paragraphs = html.match(/<p>[\s\S]*?<\/p>/g) || [];
  const legal = paragraphs.filter((p) => /Colorado/.test(p));
  assert.deepEqual(legal, ["<p>" + LAW + "</p>"]);
  assert.doesNotMatch(sitePage("/terms").replace(legal[0], ""), /Colorado/i);
});

test("paid plan terms omit removed refund, precedence, and venue clauses", () => {
  const { html, text } = paidSection();
  const removed = [
    ["non-refundable policy", /non[\s-]?refundable|no refunds|not refundable|final sale/i],
    ["7-day refund window", /\b(?:7|seven)[\s-]*days?\b|within\s+\d+\s+(?:days?|hours?)/i],
    ["precedence over other terms", /controls?|main terms|if they (?:differ|conflict)|overrides?|takes? precedence|supersedes?|https?:\/\/(?:www\.)?nodewright\.com\/terms/i],
    ["court venue", /courts?|venue|jurisdiction|disputes about/i],
  ];
  for (const [name, pattern] of removed) {
    assert.doesNotMatch(text, pattern, name);
    assert.doesNotMatch(html, pattern, name);
  }
});

test("paid plan liability cap is a self-contained paragraph", () => {
  const paragraphs = paidSection().html.match(/<p>[\s\S]*?<\/p>/g) || [];
  assert.deepEqual(paragraphs.filter((p) => /liability/i.test(p)), ["<p>" + CAP + "</p>"]);
});

test("paid plan terms contain only the intended text", () => {
  assert.equal(
    paidSection().html.trim(),
    [
      '<h2 id="paid">Paid plan</h2>',
      "<p>Team Drift Alerts early access costs $49 per month, starting at checkout. Alerts are not sending yet. This plan is for business use. Buyers must be 18 or older and authorized to buy for their organization.</p>",
      "<p>The subscription renews monthly until canceled. You can cancel anytime. Canceling stops the next charge. To cancel or ask for a refund, email " + MAIL + ". You can also cancel in the " + PORTAL + ".</p>",
      "<p>" + CAP + "</p>",
      "<p>" + LAW + "</p>",
    ].join("\n"),
  );
});

test("paid plan terms have no em or en dashes", () => {
  const { html, text } = paidSection();
  const decoded = html
    .replace(/&#(?:x([0-9a-f]+)|(\d+));?/gi, (_, hex, dec) => String.fromCodePoint(parseInt(hex || dec, hex ? 16 : 10)))
    .replace(/&(?:mdash|ndash);/gi, "\u2014");
  assert.doesNotMatch(decoded, /[\u2013\u2014]/);
  assert.doesNotMatch(text, /[\u2013\u2014]/);
});
