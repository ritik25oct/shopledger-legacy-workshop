const assert = require('node:assert/strict');
const test = require('node:test');
const invoice = require('../lib/invoice');
const orders = require('../lib/orders');
const pricing = require('../lib/pricing');
const reports = require('../lib/reports');

function makeOrder(db, items, coupon = '') {
  // Match the order route's saved line shape, which carries HSN but no GST rate.
  return orders.add(db, {
    ...pricing.computeTotals(items, coupon),
    date: '15/01/2024',
    customer: 'Asha',
    items,
    coupon
  });
}

function mixedBasket() {
  return [
    { id: 1, name: 'Rice', sku: 'RICE', hsn: '1006', price: 150, qty: 2 },
    { id: 2, name: 'Ghee', sku: 'GHEE', hsn: '0405', price: 200, qty: 1 },
    { id: 3, name: 'Tea', sku: 'TEA', hsn: '0902', price: 100, qty: 1 }
  ];
}

test('checkout apportions SAVE10 before applying each HSN slab', () => {
  const { lines, ...totals } = pricing.computeTotals(mixedBasket(), 'SAVE10');

  assert.deepEqual(totals, {
    subtotal: 600, discount: 60, taxable: 540, tax: 51.30,
    cgst: 25.65, sgst: 25.65, total: 591.30
  });
  assert.deepEqual(
    lines.map(({ hsn, gstPercent, gross, discount, taxable, tax, net }) => (
      { hsn, gstPercent, gross, discount, taxable, tax, net }
    )),
    [
      { hsn: '1006', gstPercent: 5, gross: 300, discount: 30, taxable: 270, tax: 13.50, net: 283.50 },
      { hsn: '0405', gstPercent: 12, gross: 200, discount: 20, taxable: 180, tax: 21.60, net: 201.60 },
      { hsn: '0902', gstPercent: 18, gross: 100, discount: 10, taxable: 90, tax: 16.20, net: 106.20 }
    ]
  );
});

test('printable invoice matches the billed total and GST on a mixed-rate order with SAVE10', () => {
  const db = { orders: [], nextOrderId: 1 };
  const order = makeOrder(db, mixedBasket(), 'SAVE10');
  const html = invoice.render(order);

  assert.deepEqual({
    total: html.match(/Invoice Total<\/td><td class="r">₹([^<]+)/)?.[1],
    gst: html.match(/CGST \+ SGST \(Total GST\)<\/td><td class="r">₹([^<]+)/)?.[1]
  }, {
    total: order.total.toFixed(2),
    gst: order.tax.toFixed(2)
  });
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('invoice applies each saved HSN slab to the post-discount line amount', () => {
  const db = { orders: [], nextOrderId: 1 };
  const order = makeOrder(db, mixedBasket(), 'SAVE10');
  const { rows, ...figures } = invoice.computeInvoiceFigures(order);

  assert.deepEqual(figures, {
    subtotal: 600, discount: 60, tax: 51.30, cgst: 25.65, sgst: 25.65, total: 591.30
  });
  assert.deepEqual(
    rows.map(({ hsn, gstPercent, line, lineTax }) => ({ hsn, gstPercent, line, lineTax })),
    [
      { hsn: '1006', gstPercent: 5, line: 300, lineTax: 13.50 },
      { hsn: '0405', gstPercent: 12, line: 200, lineTax: 21.60 },
      { hsn: '0902', gstPercent: 18, line: 100, lineTax: 16.20 }
    ]
  );
  const html = invoice.render(order);
  assert.match(html, /Coupon Discount \(SAVE10\)<\/td><td[^>]*>-₹60\.00/);
  assert.match(html, /5%<\/td><td class="r">₹13\.50<\/td>/);
  assert.match(html, /12%<\/td><td class="r">₹21\.60<\/td>/);
  assert.match(html, /18%<\/td><td class="r">₹16\.20<\/td>/);
});

test('invoice honors the SAVE10 cap', () => {
  const db = { orders: [], nextOrderId: 1 };
  const order = makeOrder(db, [{ name: 'Tea', hsn: '0902', price: 2000, qty: 1 }], 'SAVE10');
  const figures = invoice.computeInvoiceFigures(order);

  assert.equal(order.discount, 150);
  assert.equal(order.tax, 333);
  assert.equal(order.total, 2183);
  assert.equal(figures.discount, 150);
  assert.equal(figures.tax, 333);
  assert.equal(figures.total, 2183);
});

test('invoice subtracts a flat coupon before calculating GST', () => {
  const db = { orders: [], nextOrderId: 1 };
  const order = makeOrder(db, [{ name: 'Tea', hsn: '0902', price: 300, qty: 1 }], 'FLAT50');
  const figures = invoice.computeInvoiceFigures(order);

  assert.equal(order.discount, 50);
  assert.equal(order.tax, 45);
  assert.equal(order.total, 295);
  assert.equal(figures.discount, 50);
  assert.equal(figures.tax, 45);
  assert.equal(figures.total, 295);
});

test('invoice interprets explicit percent, decimal and zero GST rates like checkout', () => {
  const items = [
    { name: 'Percent rate', price: 100, qty: 1, gstRate: 5 },
    { name: 'Decimal rate', price: 100, qty: 1, gstRate: 0.05 },
    { name: 'Zero rate', price: 100, qty: 1, gstRate: 0 }
  ];

  const checkout = pricing.computeTotals(items);
  assert.deepEqual(checkout.lines.map(line => line.tax), [5, 5, 0]);
  assert.equal(checkout.total, 310);

  const figures = invoice.computeInvoiceFigures({ items });
  assert.deepEqual(figures.rows.map(row => row.gstPercent), [5, 5, 0]);
  assert.deepEqual(figures.rows.map(row => row.lineTax), [5, 5, 0]);
  assert.equal(figures.tax, 10);
  assert.equal(figures.total, 310);
});

test('invoice totals the rounded GST displayed on each line', () => {
  const db = { orders: [], nextOrderId: 1 };
  const order = makeOrder(db, [
    { name: 'Tea', hsn: '0902', price: 0.03, qty: 1 },
    { name: 'Coffee', hsn: '0901', price: 0.03, qty: 1 }
  ]);
  const { rows, ...figures } = invoice.computeInvoiceFigures(order);

  assert.equal(order.tax, 0.02);
  assert.equal(order.total, 0.08);
  assert.deepEqual(rows.map(row => row.lineTax), [0.01, 0.01]);
  assert.deepEqual(figures, {
    subtotal: 0.06, discount: 0, tax: 0.02, cgst: 0.01, sgst: 0.01, total: 0.08
  });
});

test('invoice and ledger agree for an undiscounted order at the default rate', () => {
  const db = { orders: [], nextOrderId: 1 };
  const order = makeOrder(db, [{ name: 'Tea', hsn: '0902', price: 100, qty: 1 }]);
  const figures = invoice.computeInvoiceFigures(order);

  assert.equal(order.tax, 18);
  assert.equal(order.total, 118);
  assert.equal(figures.tax, 18);
  assert.equal(figures.total, 118);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
  const result = reports.getGstReconciliation(db);
  assert.equal(result.mismatchCount, 0);
  assert.equal(result.rows[0].matched, true);
});

test('CURRENT BEHAVIOUR: reconciliation reports signed differences and sums their magnitudes, skipping cancelled orders', () => {
  const db = { orders: [], nextOrderId: 1 };
  makeOrder(db, mixedBasket(), 'SAVE10');
  const lowerRecordedTotal = makeOrder(db, mixedBasket(), 'SAVE10');
  lowerRecordedTotal.total = 590.30;
  const higherRecordedTotal = makeOrder(db, mixedBasket(), 'SAVE10');
  higherRecordedTotal.total = 593.30;
  const cancelled = makeOrder(db, mixedBasket());
  cancelled.status = 'cancelled';

  const { rows, ...summary } = reports.getGstReconciliation(db);

  assert.deepEqual(summary, { totalChecked: 3, mismatchCount: 2, totalDelta: 3 });
  assert.deepEqual(rows[0], {
    orderId: 1, date: '15/01/2024', customer: 'Asha', coupon: 'SAVE10',
    ledgerSubtotal: 600, ledgerDiscount: 60, ledgerTax: 51.30, ledgerTotal: 591.30,
    invoiceDiscount: 60, invoiceTax: 51.30, invoiceTotal: 591.30, delta: 0, matched: true
  });
  assert.deepEqual(rows.slice(1).map(({ orderId, ledgerTotal, invoiceTotal, delta, matched }) => (
    { orderId, ledgerTotal, invoiceTotal, delta, matched }
  )), [
    { orderId: 2, ledgerTotal: 590.30, invoiceTotal: 591.30, delta: 1, matched: false },
    { orderId: 3, ledgerTotal: 593.30, invoiceTotal: 591.30, delta: -2, matched: false }
  ]);
  assert.match(invoice.render(lowerRecordedTotal), /recorded total \(₹590\.30\) by \+₹1\.00\./);
  assert.match(invoice.render(higherRecordedTotal), /recorded total \(₹593\.30\) by -₹2\.00\./);
});

test('CURRENT BEHAVIOUR: a one-paise GST-only difference appears in reconciliation without an invoice notice', () => {
  const order = {
    id: 1,
    items: [{ name: 'Tea', hsn: '0902', price: 100, qty: 1 }],
    subtotal: 100,
    discount: 0,
    tax: 17.99,
    total: 118
  };

  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
  const { rows, ...summary } = reports.getGstReconciliation({ orders: [order] });
  assert.deepEqual(summary, { totalChecked: 1, mismatchCount: 1, totalDelta: 0 });
  assert.equal(rows[0].ledgerTax, 17.99);
  assert.equal(rows[0].invoiceTax, 18);
  assert.equal(rows[0].delta, 0);
  assert.equal(rows[0].matched, false);
});
