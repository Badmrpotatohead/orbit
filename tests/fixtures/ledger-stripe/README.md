# Stripe Ledger fixtures

`recorded.json` retains the monetary/accounting fields from Stripe's published
[API response fixtures](https://github.com/stripe/openapi/blob/master/openapi/fixtures3.json).
The downloaded document's SHA-256 is recorded in `provenance`. IDs are replaced
and unused customer/payment details are removed. The original published charge
and balance transaction are replayed by the suite.

The remaining records are **constructed response replays**, explicitly labelled
in the JSON, covering fees, a partial refund, dispute/reversal, transfer/payout,
adjustment, invoice and Checkout multi-product payments, missing mappings,
metadata, two currencies, pagination and separate account contexts. They are
not a capture of the operator's account and do not establish live API access.
Fixtures live only under `tests/fixtures`; `poll()` cannot select them, and the
test fetch replacement rejects every unrecorded endpoint. `fixture()` explicitly
loads this test namespace; it is never called by the production poll path.

API shapes are checked against Stripe's [balance transaction reference](https://docs.stripe.com/api/balance_transactions/object),
[pagination](https://docs.stripe.com/api/balance_transactions/list),
[invoice lines](https://docs.stripe.com/api/invoice-line-item/object), and
[Checkout line items](https://docs.stripe.com/api/checkout/sessions/line_items).
Basil removes `charge.invoice`; the implementation resolves the documented
[invoice payments connection](https://docs.stripe.com/changelog/basil/2025-03-31/add-support-for-multiple-partial-payments-on-invoices)
before trying Checkout. The tests exercise both recorded/legacy pointers and
that current API linkage.
