const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");
const express = require("express");

const {
  COLLECTIONS,
  PURCHASE_JSON_LIMIT,
  createPurchaseInvoice,
  createPurchaseInvoiceCommandRouter,
  confirmPrices,
  confirmReceipt,
  createPurchaseAmendment,
  decidePurchaseAmendment,
  postToAccounting,
  reviewProductTask,
  readPurchaseInvoiceView,
  readPurchaseAmendmentView,
  syncProductBranchAccounting,
  updateCatalogPrice,
} = require("../purchase-invoice-commands");
const {safeJsonErrorHandler} = require("../inter-branch-invoice-commands");
const {FakeFirestore, fakeAdmin} = require("./support/fake-firestore");

const now = new Date("2026-08-03T10:00:00.000Z");

function seed() {
  return {
    users: {
      collector: {name: "المدير العام", role: "collector", isActive: true, mustChangePassword: false},
      accountant: {name: "المحاسب", role: "accountant", isActive: true, mustChangePassword: false},
      "manager-r": {
        name: "مدير الفرع المستلم",
        role: "manager",
        branchId: "branch-r",
        isActive: true,
        mustChangePassword: false,
      },
      "manager-x": {
        name: "مدير فرع آخر",
        role: "manager",
        branchId: "branch-x",
        isActive: true,
        mustChangePassword: false,
      },
      inactive: {name: "موقوف", role: "collector", isActive: false, mustChangePassword: false},
      forced: {name: "تغيير كلمة مرور", role: "collector", isActive: true, mustChangePassword: true},
    },
    branches: {
      "main-r": {
        id: "main-r",
        name: "المقر الرئيسي",
        brand_id: "brand-r",
        branch_type: "main",
      },
      "branch-r": {
        id: "branch-r",
        name: "الفرع المستلم",
        brand_id: "brand-r",
        branch_code: "BR",
        branch_manager_id: "manager-r",
      },
      "branch-x": {
        id: "branch-x",
        name: "فرع آخر",
        brand_id: "brand-x",
        branch_code: "BX",
        branch_manager_id: "manager-x",
      },
    },
    brands: {
      "brand-r": {id: "brand-r", name: "العلامة المستلمة"},
      "brand-x": {id: "brand-x", name: "علامة أخرى"},
    },
    product_groups: {
      "group-r": {id: "group-r", brand_id: "brand-r", name: "مجموعة", active: true},
      "group-x": {id: "group-x", brand_id: "brand-x", name: "أخرى", active: true},
    },
    products: {
      "product-r": {
        id: "product-r",
        brand_id: "brand-r",
        group_id: "group-r",
        name: "مادة الكتالوج",
        active: true,
        version: 1,
        units: [{unit_id: "primary", display_value: "حبة", raw_value: "حبه"}],
      },
      "product-r-2": {
        id: "product-r-2",
        brand_id: "brand-r",
        group_id: "group-r",
        name: "مادة مطابقة",
        active: true,
        version: 2,
        units: [{unit_id: "box", display_value: "علبة", raw_value: "علبة"}],
      },
      "product-x": {
        id: "product-x",
        brand_id: "brand-x",
        group_id: "group-x",
        name: "مادة علامة أخرى",
        active: true,
        version: 1,
        units: [{unit_id: "primary", display_value: "حبة", raw_value: "حبة"}],
      },
    },
  };
}

function createPayload() {
  return {
    receiving_branch_id: "branch-r",
    currency: "YER",
    supplier_name: "مورد أول",
    supplier_invoice_number: "S-100",
    supplier_invoice_date: "2026-08-03",
    general_manager_notes: "ملاحظة عامة بلا أسعار",
    items: [
      {
        source_type: "catalog",
        product_id: "product-r",
        unit_id: "primary",
        ordered_quantity: 5,
        provisional_unit_price: 9,
      },
      {
        source_type: "unmatched",
        material_name: "مادة غير مطابقة",
        group_text: "",
        unit_text: "علبة",
        ordered_quantity: 3,
      },
    ],
  };
}

function uuidFactory() {
  let value = 0;
  return () => `generated-${String(++value).padStart(4, "0")}`;
}

async function createInvoice(firestore, key = "create-0001") {
  const randomUUID = uuidFactory();
  const result = await createPurchaseInvoice({
    firestore,
    actorUid: "collector",
    payload: createPayload(),
    idempotencyKey: key,
    timestamp: now,
    randomUUID,
  });
  return {result, randomUUID};
}

function publicItems(firestore, invoiceId) {
  return firestore.documents(`purchase_invoices/${invoiceId}/items`)
      .sort((left, right) => left.line_number - right.line_number);
}

function findTask(firestore, invoiceId) {
  return firestore.documents(COLLECTIONS.reviewTasks)
      .find((task) => task.invoice_id === invoiceId);
}

function fillUtf8Bytes(prefix, maximumBytes, character = "م") {
  const prefixBytes = Buffer.byteLength(prefix, "utf8");
  const characterBytes = Buffer.byteLength(character, "utf8");
  const count = Math.floor((maximumBytes - prefixBytes) / characterBytes);
  const remainder = maximumBytes - prefixBytes - (count * characterBytes);
  return `${prefix}${character.repeat(count)}${"x".repeat(remainder)}`;
}

test("collector creates an atomic scalable purchase invoice and unmatched task without public prices", async () => {
  const firestore = new FakeFirestore(seed());
  const {result} = await createInvoice(firestore);
  const invoiceId = result.responseData.invoice_id;
  const invoice = firestore.document(COLLECTIONS.invoices, invoiceId);
  const items = publicItems(firestore, invoiceId);
  const protectedPrice = firestore.document(COLLECTIONS.prices, invoiceId);
  const task = findTask(firestore, invoiceId);

  assert.equal(result.statusCode, 201);
  assert.equal(result.responseData.purchase_number, "BR000");
  assert.equal(invoice.purchase_number, "BR000");
  assert.deepEqual(
      firestore.document(COLLECTIONS.counters, "branch-r"),
      {
        id: "branch-r",
        scope: "receiving_branch",
        branch_id: "branch-r",
        branch_code: "BR",
        next_number: 1,
        last_purchase_number: "BR000",
        last_invoice_id: invoiceId,
        last_updated: now,
      },
  );
  assert.equal(invoice.status, "pendingReceiverReview");
  assert.equal(invoice.receiving_branch_type, "branch");
  assert.equal(invoice.item_count, 2);
  assert.equal(invoice.items, undefined);
  assert.equal(items.length, 2);
  assert.equal(items[0].canonical_product_id, "product-r");
  assert.equal(items[1].review_status, "pending_review");
  assert.equal(task.original_material_name, "مادة غير مطابقة");
  assert.equal(task.original_group_text, "");
  assert.deepEqual(protectedPrice.provisional_items, [{item_id: items[0].item_id, unit_price: 9}]);
  assert.equal(protectedPrice.pricing_mode, "initial_purchase");
  for (const value of [invoice, ...items, ...firestore.documents(COLLECTIONS.events)]) {
    assert.doesNotMatch(JSON.stringify(value), /unit_price|line_total|invoice_total|accounting_reference/);
  }
  const notificationText = JSON.stringify(firestore.documents(COLLECTIONS.notifications));
  assert.doesNotMatch(notificationText, /unit_price|line_total|invoice_total|accounting_reference|\b9\b/);
});

test("legacy purchase headers without the branch-type marker remain transition-compatible", async () => {
  const firestore = new FakeFirestore(seed());
  const {result} = await createInvoice(firestore, "legacy-header-branch-type-1");
  const invoiceId = result.responseData.invoice_id;
  // Historical public headers were written before this explicitly persisted
  // normal-branch marker. They must remain operational without data migration.
  const legacyInvoice = firestore._collection(COLLECTIONS.invoices).get(invoiceId);
  delete legacyInvoice.receiving_branch_type;
  // Before branch-scoped numbering, human-facing numbers used the old global
  // PUR prefix. A number format must never prevent an existing invoice from
  // completing its original workflow.
  legacyInvoice.purchase_number = "PUR-0014";
  // Branch-scoped invoice numbering was also introduced later. A missing code
  // must not prevent the branch manager from completing a historical invoice.
  delete firestore._collection(COLLECTIONS.branches).get("branch-r").branch_code;
  const items = publicItems(firestore, invoiceId);
  const receipt = await confirmReceipt({
    firestore,
    actorUid: "manager-r",
    invoiceId,
    payload: {
      expected_revision: 1,
      items: items.map((item) => ({
        item_id: item.item_id,
        received_quantity: item.ordered_quantity,
        damaged_quantity: 0,
        missing_quantity: 0,
      })),
    },
    idempotencyKey: "legacy-header-branch-type-receipt-1",
    timestamp: now,
  });
  assert.equal(receipt.responseData.status, "pendingAccountingEntry");
  assert.equal(firestore.document(COLLECTIONS.invoices, invoiceId).purchase_number, "PUR-0014");
});

test("a pending amendment freezes invoice workflow transitions until it is decided", async () => {
  const firestore = new FakeFirestore(seed());
  const {result} = await createInvoice(firestore, "freeze-pending-amendment-1");
  const invoiceId = result.responseData.invoice_id;
  const items = publicItems(firestore, invoiceId);
  const amendment = await createPurchaseAmendment({
    firestore,
    actorUid: "collector",
    invoiceId,
    payload: {
      expected_revision: 1,
      reason: "Correct the supplier reference before receipt.",
      changes: {supplier_invoice_number: "S-101"},
    },
    idempotencyKey: "freeze-pending-amendment-request-1",
    timestamp: now,
  });
  await assert.rejects(() => confirmReceipt({
    firestore,
    actorUid: "manager-r",
    invoiceId,
    payload: {
      expected_revision: 1,
      items: items.map((item) => ({
        item_id: item.item_id,
        received_quantity: item.ordered_quantity,
        damaged_quantity: 0,
        missing_quantity: 0,
      })),
    },
    idempotencyKey: "freeze-pending-amendment-receipt-1",
    timestamp: now,
  }), (error) => error.code === "active-amendment-exists");
  await decidePurchaseAmendment({
    firestore,
    actorUid: "collector",
    invoiceId,
    amendmentId: amendment.responseData.amendment_id,
    payload: {expected_revision: 1, decision: "apply"},
    idempotencyKey: "freeze-pending-amendment-apply-1",
    timestamp: now,
  });
  const receipt = await confirmReceipt({
    firestore,
    actorUid: "manager-r",
    invoiceId,
    payload: {
      expected_revision: 2,
      items: items.map((item) => ({
        item_id: item.item_id,
        received_quantity: item.ordered_quantity,
        damaged_quantity: 0,
        missing_quantity: 0,
      })),
    },
    idempotencyKey: "freeze-pending-amendment-receipt-2",
    timestamp: now,
  });
  assert.equal(receipt.responseData.status, "pendingAccountingEntry");
});

test("collector and accountant update protected catalog price memory by product, unit, and currency", async () => {
  const firestore = new FakeFirestore(seed());
  const first = await updateCatalogPrice({
    firestore,
    actorUid: "collector",
    payload: {product_id: "product-r", unit_id: "primary", currency: "SAR", price: 45},
    idempotencyKey: "catalog-price-first-1",
    timestamp: now,
  });
  assert.equal(first.statusCode, 200);
  const latest = firestore.documents(COLLECTIONS.priceLatest)[0];
  const history = firestore.documents(COLLECTIONS.priceHistory)[0];
  assert.equal(latest.brand_id, "brand-r");
  assert.equal(latest.product_id, "product-r");
  assert.equal(latest.unit_id, "primary");
  assert.equal(latest.currency, "SAR");
  assert.equal(latest.price, 45);
  assert.equal(latest.source_type, "catalog_manual");
  assert.equal(latest.source_invoice_id, "");
  assert.equal(history.changed_by_role, "collector");
  assert.equal(firestore.document(COLLECTIONS.products, "product-r").price, undefined);

  const replay = await updateCatalogPrice({
    firestore,
    actorUid: "collector",
    payload: {product_id: "product-r", unit_id: "primary", currency: "SAR", price: 45},
    idempotencyKey: "catalog-price-first-1",
    timestamp: now,
  });
  assert.equal(replay.replay, true);
  assert.equal(firestore.documents(COLLECTIONS.priceHistory).length, 1);

  await updateCatalogPrice({
    firestore,
    actorUid: "accountant",
    payload: {product_id: "product-r", unit_id: "primary", currency: "SAR", price: 48},
    idempotencyKey: "catalog-price-second-1",
    timestamp: now,
  });
  const updated = firestore.documents(COLLECTIONS.priceLatest)[0];
  const updatedHistory = firestore.documents(COLLECTIONS.priceHistory)
      .find((entry) => entry.version === 2);
  assert.equal(updated.price, 48);
  assert.equal(updated.version, 2);
  assert.equal(updatedHistory.previous_price, 45);
  assert.equal(updatedHistory.previous_source_invoice_id, undefined);

  await assert.rejects(() => updateCatalogPrice({
    firestore,
    actorUid: "manager-r",
    payload: {product_id: "product-r", unit_id: "primary", currency: "SAR", price: 50},
    idempotencyKey: "catalog-price-manager-1",
    timestamp: now,
  }), (error) => error.code === "forbidden");
});

test("purchase numbers are atomic, sequential, and independent of optional supplier references", async () => {
  const firestore = new FakeFirestore(seed());
  const first = await createPurchaseInvoice({
    firestore,
    actorUid: "collector",
    payload: createPayload(),
    idempotencyKey: "purchase-number-1",
    timestamp: now,
    randomUUID: uuidFactory(),
  });
  const secondPayload = createPayload();
  delete secondPayload.supplier_name;
  delete secondPayload.supplier_invoice_number;
  delete secondPayload.supplier_invoice_date;
  const second = await createPurchaseInvoice({
    firestore,
    actorUid: "collector",
    payload: secondPayload,
    idempotencyKey: "purchase-number-2",
    timestamp: now,
    randomUUID: uuidFactory(),
  });
  const thirdPayload = createPayload();
  thirdPayload.supplier_invoice_number = "PAPER-3";
  const third = await createPurchaseInvoice({
    firestore,
    actorUid: "collector",
    payload: thirdPayload,
    idempotencyKey: "purchase-number-3",
    timestamp: now,
    randomUUID: uuidFactory(),
  });

  assert.deepEqual(
      [first, second, third].map((result) => result.responseData.purchase_number),
      ["BR000", "BR001", "BR002"],
  );
  const thirdInvoice = firestore.document(COLLECTIONS.invoices, third.responseData.invoice_id);
  assert.equal(thirdInvoice.supplier_invoice_number, "PAPER-3");
  assert.equal(firestore.document(COLLECTIONS.counters, "branch-r").next_number, 3);
});

test("concurrent purchase creation allocates distinct sequential system numbers", async () => {
  const firestore = new FakeFirestore(seed());
  const results = await Promise.all(Array.from({length: 4}, (_, index) => {
    const payload = createPayload();
    payload.supplier_invoice_number = `CONCURRENT-${index}`;
    return createPurchaseInvoice({
      firestore,
      actorUid: "collector",
      payload,
      idempotencyKey: `concurrent-purchase-${index}`,
      timestamp: now,
      randomUUID: uuidFactory(),
    });
  }));

  assert.deepEqual(
      results.map((result) => result.responseData.purchase_number).sort(),
      ["BR000", "BR001", "BR002", "BR003"],
  );
  assert.equal(firestore.document(COLLECTIONS.counters, "branch-r").next_number, 4);
});

test("creation validates collector role, receiving brand ownership, duplicates, and idempotency", async () => {
  const firestore = new FakeFirestore(seed());
  const randomUUID = uuidFactory();
  await assert.rejects(() => createPurchaseInvoice({
    firestore,
    actorUid: "manager-r",
    payload: createPayload(),
    idempotencyKey: "wrong-role-1",
    timestamp: now,
    randomUUID,
  }), (error) => error.code === "forbidden");
  delete firestore._collection(COLLECTIONS.branches).get("branch-r").branch_code;
  await assert.rejects(() => createPurchaseInvoice({
    firestore,
    actorUid: "collector",
    payload: createPayload(),
    idempotencyKey: "missing-branch-code-1",
    timestamp: now,
    randomUUID,
  }), (error) => error.code === "branch-code-missing");
  firestore._collection(COLLECTIONS.branches).get("branch-r").branch_code = "BR";
  const wrongBrand = createPayload();
  wrongBrand.items[0] = {...wrongBrand.items[0], product_id: "product-x"};
  await assert.rejects(() => createPurchaseInvoice({
    firestore,
    actorUid: "collector",
    payload: wrongBrand,
    idempotencyKey: "wrong-brand-1",
    timestamp: now,
    randomUUID,
  }), (error) => error.code === "product-brand-mismatch");

  const first = await createPurchaseInvoice({
    firestore,
    actorUid: "collector",
    payload: createPayload(),
    idempotencyKey: "same-request-1",
    timestamp: now,
    randomUUID,
  });
  const replay = await createPurchaseInvoice({
    firestore,
    actorUid: "collector",
    payload: createPayload(),
    idempotencyKey: "same-request-1",
    timestamp: now,
    randomUUID,
  });
  assert.equal(replay.replay, true);
  assert.equal(replay.responseData.invoice_id, first.responseData.invoice_id);
  await assert.rejects(() => createPurchaseInvoice({
    firestore,
    actorUid: "collector",
    payload: {...createPayload(), supplier_invoice_number: "S-101"},
    idempotencyKey: "same-request-1",
    timestamp: now,
    randomUUID,
  }), (error) => error.code === "idempotency-conflict");
  await assert.rejects(() => createPurchaseInvoice({
    firestore,
    actorUid: "collector",
    payload: createPayload(),
    idempotencyKey: "duplicate-supplier-2",
    timestamp: now,
    randomUUID,
  }), (error) => error.code === "duplicate-supplier-invoice");
});

test("purchase creation rejects a transfer-only Main Branch without writing an invoice or counter", async () => {
  const firestore = new FakeFirestore(seed());
  const payload = {...createPayload(), receiving_branch_id: "main-r"};

  await assert.rejects(() => createPurchaseInvoice({
    firestore,
    actorUid: "collector",
    payload,
    idempotencyKey: "main-branch-purchase-1",
    timestamp: now,
    randomUUID: uuidFactory(),
  }), (error) => error.code === "branch-not-found" && error.status === 404);

  assert.equal(firestore.documents(COLLECTIONS.invoices).length, 0);
  assert.equal(firestore.document(COLLECTIONS.counters, "branch-r"), undefined);
});

test("new receipt is non-blocking with unresolved review tasks and goes directly to accounting", async () => {
  const firestore = new FakeFirestore(seed());
  const payloadWithSale = createPayload();
  payloadWithSale.items[1].sale_unit_price = 12;
  const result = await createPurchaseInvoice({
    firestore, actorUid: "collector", payload: payloadWithSale,
    idempotencyKey: "receipt-unmatched-sale-1", timestamp: now, randomUUID: uuidFactory(),
  });
  const invoiceId = result.responseData.invoice_id;
  const items = publicItems(firestore, invoiceId);
  const payload = {
    expected_revision: 1,
    receiver_notes: "تم الاستلام",
    items: items.map((item) => ({
      item_id: item.item_id,
      received_quantity: item.ordered_quantity,
      damaged_quantity: 0,
      missing_quantity: 0,
    })),
  };
  await assert.rejects(() => confirmReceipt({
    firestore,
    actorUid: "manager-x",
    invoiceId,
    payload,
    idempotencyKey: "cross-branch-1",
    timestamp: now,
  }), (error) => error.code === "forbidden");
  const receipt = await confirmReceipt({
    firestore,
    actorUid: "manager-r",
    invoiceId,
    payload,
    idempotencyKey: "receipt-0001",
    timestamp: now,
  });
  assert.equal(receipt.responseData.status, "pendingAccountingEntry");
  assert.equal(firestore.document(COLLECTIONS.prices, invoiceId).pricing_state, "provisional");
  assert.deepEqual(firestore.document(COLLECTIONS.prices, invoiceId).sale_prices,
      [{item_id: items[1].item_id, unit_price: 12}]);
  assert.equal(findTask(firestore, invoiceId).status, "pending_review");
});

test("new fully priced purchase confirms protected prices and bypasses the collector pricing step", async () => {
  const firestore = new FakeFirestore(seed());
  const payload = createPayload();
  payload.items = [payload.items[0]];
  payload.items[0].sale_unit_price = 15;
  const created = await createPurchaseInvoice({
    firestore,
    actorUid: "collector",
    payload,
    idempotencyKey: "initial-price-complete-1",
    timestamp: now,
    randomUUID: uuidFactory(),
  });
  const invoiceId = created.responseData.invoice_id;
  const [item] = publicItems(firestore, invoiceId);
  assert.deepEqual(firestore.document(COLLECTIONS.prices, invoiceId).sale_prices,
      [{item_id: item.item_id, unit_price: 15}]);
  // Match the ordering contract enforced by the real Firestore SDK.  This
  // protects the manager confirmation path from a read-after-write regression.
  firestore.enforceReadsBeforeWrites = true;
  const receipt = await confirmReceipt({
    firestore,
    actorUid: "manager-r",
    invoiceId,
    payload: {
      expected_revision: 1,
      items: [{
        item_id: item.item_id,
        received_quantity: 5,
        damaged_quantity: 0,
        missing_quantity: 0,
      }],
    },
    idempotencyKey: "initial-price-receipt-1",
    timestamp: now,
  });
  const price = firestore.document(COLLECTIONS.prices, invoiceId);
  assert.equal(receipt.responseData.status, "pendingAccountingEntry");
  assert.equal(firestore.document(COLLECTIONS.invoices, invoiceId).status, "pendingAccountingEntry");
  assert.equal(price.pricing_state, "confirmed");
  assert.equal(price.items[0].received_quantity, 5);
  assert.equal(price.items[0].line_total, 45);
  assert.equal(price.confirmed_by_role, "collector");
  assert.deepEqual(price.sale_prices, [{item_id: item.item_id, unit_price: 15}]);
  assert.doesNotMatch(
      JSON.stringify(firestore.document(COLLECTIONS.invoices, invoiceId)),
      /unit_price|line_total|invoice_total/,
  );
});

test("receiving manager sees only sale prices and sale amendments wait for all participants", async () => {
  const firestore = new FakeFirestore(seed());
  const payload = createPayload();
  payload.items = [{...payload.items[0], sale_unit_price: 15}];
  const created = await createPurchaseInvoice({firestore, actorUid: "collector", payload,
    idempotencyKey: "sale-amend-create-1", timestamp: now, randomUUID: uuidFactory()});
  const invoiceId = created.responseData.invoice_id;
  const item = publicItems(firestore, invoiceId)[0];
  const view = await readPurchaseInvoiceView({firestore, actorUid: "manager-r", invoiceId});
  assert.deepEqual(view.sale_prices, [{item_id: item.item_id, unit_price: 15}]);
  assert.doesNotMatch(JSON.stringify({invoice: view.invoice, items: view.items}), /unit_price|invoice_total/);
  await assert.rejects(() => readPurchaseInvoiceView({firestore, actorUid: "manager-x", invoiceId}),
      (error) => error.code === "not-found");
  const request = await createPurchaseAmendment({firestore, actorUid: "manager-r", invoiceId,
    payload: {expected_revision: 1, reason: "تحديث سعر البيع", changes: {},
      sale_price_items: [{item_id: item.item_id, unit_price: 20}]},
    idempotencyKey: "sale-amend-request-1", timestamp: now});
  const amendmentId = request.responseData.amendment_id;
  const amendment = await readPurchaseAmendmentView({firestore, actorUid: "manager-r", invoiceId, amendmentId});
  assert.deepEqual(amendment.sale_price_changes, [{item_id: item.item_id, before: 15, after: 20}]);
  assert.doesNotMatch(JSON.stringify(amendment), /old_unit_price|new_unit_price|price_items/);
  assert.equal(firestore.document(COLLECTIONS.prices, invoiceId).sale_prices[0].unit_price, 15);
  await decidePurchaseAmendment({firestore, actorUid: "collector", invoiceId, amendmentId,
    payload: {expected_revision: 1, decision: "approve"},
    idempotencyKey: "sale-amend-approve-1", timestamp: now});
  assert.equal(firestore.document(COLLECTIONS.prices, invoiceId).sale_prices[0].unit_price, 20);
  assert.equal(firestore.document(COLLECTIONS.prices, invoiceId).provisional_items[0].unit_price, 9);
  const rejected = await createPurchaseAmendment({firestore, actorUid: "manager-r", invoiceId,
    payload: {expected_revision: 2, reason: "إزالة سعر البيع", changes: {},
      sale_price_items: [{item_id: item.item_id, unit_price: null}]},
    idempotencyKey: "sale-amend-reject-create-1", timestamp: now});
  await decidePurchaseAmendment({firestore, actorUid: "collector", invoiceId,
    amendmentId: rejected.responseData.amendment_id,
    payload: {expected_revision: 2, decision: "reject", reason: "غير مناسب"},
    idempotencyKey: "sale-amend-reject-1", timestamp: now});
  assert.equal(firestore.document(COLLECTIONS.prices, invoiceId).sale_prices[0].unit_price, 20);
});

test("sale prices remain visible to the receiving manager after accounting posting", async () => {
  const firestore = new FakeFirestore(seed());
  const payload = createPayload();
  payload.items = [{...payload.items[0], sale_unit_price: 19}];
  const created = await createPurchaseInvoice({firestore, actorUid: "collector", payload,
    idempotencyKey: "sale-post-create-1", timestamp: now, randomUUID: uuidFactory()});
  const invoiceId = created.responseData.invoice_id;
  const item = publicItems(firestore, invoiceId)[0];
  await confirmReceipt({firestore, actorUid: "manager-r", invoiceId,
    payload: {expected_revision: 1, items: [{item_id: item.item_id, received_quantity: 5,
      damaged_quantity: 0, missing_quantity: 0}]},
    idempotencyKey: "sale-post-receipt-1", timestamp: now});
  await postToAccounting({firestore, actorUid: "accountant", invoiceId,
    payload: {expected_revision: 2, accounting_reference: "ACC-1", override_unresolved_materials: false},
    idempotencyKey: "sale-post-accounting-1", timestamp: now});
  const view = await readPurchaseInvoiceView({firestore, actorUid: "manager-r", invoiceId});
  assert.deepEqual(view.sale_prices, [{item_id: item.item_id, unit_price: 19}]);
  assert.doesNotMatch(JSON.stringify(view.invoice), /accounting_reference|invoice_total/);
});

test("receipt variance remains immutable until the receiving manager and creator approve an amendment", async () => {
  const firestore = new FakeFirestore(seed());
  const payload = createPayload();
  payload.items = [payload.items[0]];
  const created = await createPurchaseInvoice({
    firestore,
    actorUid: "collector",
    payload,
    idempotencyKey: "receipt-variance-create-1",
    timestamp: now,
    randomUUID: uuidFactory(),
  });
  const invoiceId = created.responseData.invoice_id;
  const [item] = publicItems(firestore, invoiceId);
  await assert.rejects(() => confirmReceipt({
    firestore,
    actorUid: "manager-r",
    invoiceId,
    payload: {
      expected_revision: 1,
      items: [{item_id: item.item_id, received_quantity: 2}],
    },
    idempotencyKey: "receipt-variance-rejected-1",
    timestamp: now,
  }), (error) =>
    error?.code === "receipt-quantity-difference-requires-amendment");
  assert.equal(publicItems(firestore, invoiceId)[0].ordered_quantity, 5);
  assert.equal(publicItems(firestore, invoiceId)[0].received_quantity, undefined);

  const amendment = await createPurchaseAmendment({
    firestore,
    actorUid: "manager-r",
    invoiceId,
    payload: {
      expected_revision: 1,
      reason: "الكمية الفعلية المستلمة أقل من الكمية المطلوبة.",
      changes: {},
      item_changes: [{item_id: item.item_id, ordered_quantity: 2}],
    },
    idempotencyKey: "receipt-variance-amendment-1",
    timestamp: now,
  });
  const amendmentId = amendment.responseData.amendment_id;
  const storedAmendment = firestore.document(COLLECTIONS.amendments, amendmentId);
  assert.deepEqual(
      new Set(storedAmendment.required_approvers.map((entry) => entry.uid)),
      new Set(["collector", "manager-r"]),
  );
  await decidePurchaseAmendment({
    firestore,
    actorUid: "collector",
    invoiceId,
    amendmentId,
    payload: {expected_revision: 1, decision: "approve"},
    idempotencyKey: "receipt-variance-creator-approve-1",
    timestamp: now,
  });
  assert.equal(publicItems(firestore, invoiceId)[0].ordered_quantity, 2);
  assert.equal(firestore.document(COLLECTIONS.invoices, invoiceId).revision, 2);
  await confirmReceipt({
    firestore,
    actorUid: "manager-r",
    invoiceId,
    payload: {
      expected_revision: 2,
      items: [{item_id: item.item_id, received_quantity: 2}],
    },
    idempotencyKey: "receipt-variance-confirmed-1",
    timestamp: now,
  });
  assert.equal(publicItems(firestore, invoiceId)[0].received_quantity, 2);
});

test("approved currency amendment resets protected prices for the new currency", async () => {
  const firestore = new FakeFirestore(seed());
  const payload = createPayload();
  payload.items = [payload.items[0]];
  const created = await createPurchaseInvoice({
    firestore,
    actorUid: "collector",
    payload,
    idempotencyKey: "currency-amendment-create-1",
    timestamp: now,
    randomUUID: uuidFactory(),
  });
  const invoiceId = created.responseData.invoice_id;
  const amendment = await createPurchaseAmendment({
    firestore,
    actorUid: "collector",
    invoiceId,
    payload: {
      expected_revision: 1,
      reason: "فاتورة المورد مقيدة بعملة مختلفة.",
      changes: {currency: "SAR"},
    },
    idempotencyKey: "currency-amendment-request-1",
    timestamp: now,
  });
  await decidePurchaseAmendment({
    firestore,
    actorUid: "collector",
    invoiceId,
    amendmentId: amendment.responseData.amendment_id,
    payload: {expected_revision: 1, decision: "apply"},
    idempotencyKey: "currency-amendment-apply-1",
    timestamp: now,
  });
  const invoice = firestore.document(COLLECTIONS.invoices, invoiceId);
  const price = firestore.document(COLLECTIONS.prices, invoiceId);
  assert.equal(invoice.currency, "SAR");
  assert.equal(price.currency, "SAR");
  assert.equal(price.pricing_state, "provisional");
  assert.deepEqual(price.provisional_items, []);
  assert.equal(price.items, undefined);
});

test("a fully approved protected price amendment keeps an accounting-ready invoice confirmed", async () => {
  const firestore = new FakeFirestore(seed());
  const payload = createPayload();
  payload.items = [payload.items[0]];
  const created = await createPurchaseInvoice({
    firestore,
    actorUid: "collector",
    payload,
    idempotencyKey: "confirmed-amendment-create-1",
    timestamp: now,
    randomUUID: uuidFactory(),
  });
  const invoiceId = created.responseData.invoice_id;
  const [item] = publicItems(firestore, invoiceId);
  await confirmReceipt({
    firestore,
    actorUid: "manager-r",
    invoiceId,
    payload: {
      expected_revision: 1,
      items: [{
        item_id: item.item_id,
        received_quantity: 5,
        damaged_quantity: 0,
        missing_quantity: 0,
      }],
    },
    idempotencyKey: "confirmed-amendment-receipt-1",
    timestamp: now,
  });
  const amendment = await createPurchaseAmendment({
    firestore,
    actorUid: "collector",
    invoiceId,
    payload: {
      expected_revision: 2,
      reason: "Correct a protected agreed price before posting.",
      changes: {},
      price_items: [{item_id: item.item_id, unit_price: 12}],
    },
    idempotencyKey: "confirmed-amendment-request-1",
    timestamp: now,
  });
  const amendmentId = amendment.responseData.amendment_id;
  const publicAmendment = firestore.document(COLLECTIONS.amendments, amendmentId);
  assert.equal(publicAmendment.includes_protected_price_changes, true);
  assert.doesNotMatch(JSON.stringify(publicAmendment), /unit_price|line_total|invoice_total/);
  await decidePurchaseAmendment({
    firestore, actorUid: "manager-r", invoiceId, amendmentId,
    payload: {expected_revision: 2, decision: "approve"},
    idempotencyKey: "confirmed-amendment-manager-1", timestamp: now,
  });
  const invoice = firestore.document(COLLECTIONS.invoices, invoiceId);
  const price = firestore.document(COLLECTIONS.prices, invoiceId);
  assert.equal(invoice.status, "pendingAccountingEntry");
  assert.equal(invoice.revision, 3);
  assert.equal(price.pricing_state, "confirmed");
  assert.equal(price.items[0].unit_price, 12);
  assert.equal(price.items[0].line_total, 60);
  assert.equal(price.invoice_total, 60);
  assert.doesNotMatch(JSON.stringify(invoice), /unit_price|line_total|invoice_total/);
});

test("legacy purchase price drafts remain on the collector pricing path", async () => {
  const firestore = new FakeFirestore(seed());
  const {result} = await createInvoice(firestore, "legacy-price-flow-1");
  const invoiceId = result.responseData.invoice_id;
  const prices = firestore._collection(COLLECTIONS.prices);
  const legacyPrice = prices.get(invoiceId);
  delete legacyPrice.pricing_mode;
  prices.set(invoiceId, legacyPrice);
  const items = publicItems(firestore, invoiceId);
  const receipt = await confirmReceipt({
    firestore,
    actorUid: "manager-r",
    invoiceId,
    payload: {
      expected_revision: 1,
      items: items.map((item) => ({
        item_id: item.item_id,
        received_quantity: item.ordered_quantity,
        damaged_quantity: 0,
        missing_quantity: 0,
      })),
    },
    idempotencyKey: "legacy-price-receipt-1",
    timestamp: now,
  });
  assert.equal(receipt.responseData.status, "pendingPriceEntry");
  const priced = await confirmPrices({
    firestore,
    actorUid: "collector",
    invoiceId,
    payload: {
      expected_revision: 2,
      items: publicItems(firestore, invoiceId).map((item) => ({
        item_id: item.item_id,
        unit_price: 10,
      })),
    },
    idempotencyKey: "legacy-price-confirm-1",
    timestamp: now,
  });
  assert.equal(priced.responseData.status, "pendingAccountingEntry");
  const posted = await postToAccounting({
    firestore,
    actorUid: "accountant",
    invoiceId,
    payload: {
      expected_revision: 3,
      accounting_reference: "LEGACY-PUR-001",
      override_unresolved_materials: true,
      override_reason: "Historical invoice reviewed before posting.",
    },
    idempotencyKey: "legacy-price-post-1",
    timestamp: now,
  });
  assert.equal(posted.responseData.status, "postedToAccounting");
});

test("each workflow command fails closed for the wrong role or state", async () => {
  const firestore = new FakeFirestore(seed());
  const {result, randomUUID} = await createInvoice(firestore);
  const invoiceId = result.responseData.invoice_id;
  const items = publicItems(firestore, invoiceId);
  const receiptPayload = {
    expected_revision: 1,
    items: items.map((item) => ({
      item_id: item.item_id,
      received_quantity: item.ordered_quantity,
      damaged_quantity: 0,
      missing_quantity: 0,
    })),
  };
  const pricePayload = {
    expected_revision: 1,
    items: items.map((item) => ({item_id: item.item_id, unit_price: 1})),
  };
  const postingPayload = {
    expected_revision: 1,
    accounting_reference: "ACC-X",
    override_unresolved_materials: false,
  };
  const task = findTask(firestore, invoiceId);

  await assert.rejects(() => confirmReceipt({
    firestore, actorUid: "collector", invoiceId, payload: receiptPayload,
    idempotencyKey: "role-receipt-1", timestamp: now,
  }), (error) => error.code === "forbidden");
  await assert.rejects(() => confirmPrices({
    firestore, actorUid: "manager-r", invoiceId, payload: pricePayload,
    idempotencyKey: "role-price-1", timestamp: now,
  }), (error) => error.code === "forbidden");
  await assert.rejects(() => confirmPrices({
    firestore, actorUid: "collector", invoiceId, payload: pricePayload,
    idempotencyKey: "state-price-1", timestamp: now,
  }), (error) => error.code === "invalid-state");
  await assert.rejects(() => postToAccounting({
    firestore, actorUid: "collector", invoiceId, payload: postingPayload,
    idempotencyKey: "role-post-1", timestamp: now,
  }), (error) => error.code === "forbidden");
  await assert.rejects(() => postToAccounting({
    firestore, actorUid: "accountant", invoiceId, payload: postingPayload,
    idempotencyKey: "state-post-1", timestamp: now,
  }), (error) => error.code === "invalid-state");
  await assert.rejects(() => reviewProductTask({
    firestore,
    actorUid: "manager-r",
    taskId: task.id,
    payload: {
      expected_revision: 1,
      expected_invoice_revision: 1,
      action: "request_clarification",
      note: "اختبار",
    },
    idempotencyKey: "role-review-1",
    timestamp: now,
    randomUUID,
  }), (error) => error.code === "forbidden");
  for (const actorUid of ["inactive", "forced"]) {
    await assert.rejects(() => createPurchaseInvoice({
      firestore,
      actorUid,
      payload: createPayload(),
      idempotencyKey: `blocked-${actorUid}`,
      timestamp: now,
      randomUUID,
    }), (error) => error.code === "forbidden");
  }
});

test("full workflow blocks unresolved posting, supports audited override, and late reconciliation locks history", async () => {
  const firestore = new FakeFirestore(seed());
  const {result, randomUUID} = await createInvoice(firestore);
  const invoiceId = result.responseData.invoice_id;
  let items = publicItems(firestore, invoiceId);
  await confirmReceipt({
    firestore,
    actorUid: "manager-r",
    invoiceId,
    payload: {
      expected_revision: 1,
      items: items.map((item) => ({
        item_id: item.item_id,
        received_quantity: item.ordered_quantity,
        damaged_quantity: 0,
        missing_quantity: 0,
      })),
    },
    idempotencyKey: "receipt-full-1",
    timestamp: now,
  });
  items = publicItems(firestore, invoiceId);
  await confirmPrices({
    firestore,
    actorUid: "accountant",
    invoiceId,
    payload: {
    expected_revision: 2,
      items: items.map((item, index) => ({item_id: item.item_id, unit_price: 10 + index})),
    },
    idempotencyKey: "prices-full-1",
    timestamp: now,
  });
  const posting = {
    expected_revision: 3,
    accounting_reference: "ACC-1",
    override_unresolved_materials: false,
  };
  await assert.rejects(() => postToAccounting({
    firestore,
    actorUid: "accountant",
    invoiceId,
    payload: posting,
    idempotencyKey: "post-blocked-1",
    timestamp: now,
  }), (error) => error.code === "unresolved-materials");
  await postToAccounting({
    firestore,
    actorUid: "accountant",
    invoiceId,
    payload: {
      ...posting,
      override_unresolved_materials: true,
      override_reason: "ضرورة إقفال الفترة مع متابعة المادة",
      accountant_notes: "ملاحظة محمية",
    },
    idempotencyKey: "post-override-1",
    timestamp: now,
  });
  const lockedBefore = firestore.document(COLLECTIONS.prices, invoiceId);
  assert.equal(lockedBefore.locked, true);
  assert.equal(lockedBefore.posting_override.used, true);
  assert.equal(firestore.document(COLLECTIONS.invoices, invoiceId).accounting_reference, undefined);
  assert.equal(firestore.document(COLLECTIONS.invoices, invoiceId).status, "postedToAccounting");

  const task = findTask(firestore, invoiceId);
  await reviewProductTask({
    firestore,
    actorUid: "accountant",
    taskId: task.id,
    payload: {
      expected_revision: 1,
      expected_invoice_revision: 4,
      action: "link_existing",
      product_id: "product-r-2",
      unit_id: "box",
    },
    idempotencyKey: "late-link-0001",
    timestamp: new Date("2026-08-04T10:00:00.000Z"),
    randomUUID,
  });
  const lockedAfter = firestore.document(COLLECTIONS.prices, invoiceId);
  assert.deepEqual(lockedAfter, lockedBefore);
  const reconciledTask = firestore.document(COLLECTIONS.reviewTasks, task.id);
  assert.equal(reconciledTask.status, "linked_material");
  assert.equal(reconciledTask.original_material_name, "مادة غير مطابقة");
  const reconciledItem = publicItems(firestore, invoiceId).find((item) => item.item_id === task.item_id);
  assert.equal(reconciledItem.original_material_name, "مادة غير مطابقة");
  assert.equal(reconciledItem.canonical_product_id, "product-r-2");
  assert.equal(firestore.documents(COLLECTIONS.priceHistory).length, 2);

  await reviewProductTask({
    firestore,
    actorUid: "accountant",
    taskId: task.id,
    payload: {
      expected_revision: 2,
      expected_invoice_revision: 5,
      action: "mark_synchronized",
      accounting_reference: "MAT-22",
    },
    idempotencyKey: "late-sync-0001",
    timestamp: new Date("2026-08-04T10:05:00.000Z"),
    randomUUID,
  });
  assert.equal(
      firestore.document(COLLECTIONS.reviewTasks, task.id).status,
      "synchronized",
  );
  assert.deepEqual(firestore.document(COLLECTIONS.prices, invoiceId), lockedBefore);
  assert.equal(firestore.documents(COLLECTIONS.priceHistory).length, 2);
});

test("review clarification cycle and concurrent revision checks are enforced", async () => {
  const firestore = new FakeFirestore(seed());
  const {result, randomUUID} = await createInvoice(firestore);
  const invoiceId = result.responseData.invoice_id;
  let task = findTask(firestore, invoiceId);
  await reviewProductTask({
    firestore,
    actorUid: "accountant",
    taskId: task.id,
    payload: {
      expected_revision: 1,
      expected_invoice_revision: 1,
      action: "request_clarification",
      note: "وضح الوحدة",
    },
    idempotencyKey: "clarify-0001",
    timestamp: now,
    randomUUID,
  });
  task = firestore.document(COLLECTIONS.reviewTasks, task.id);
  assert.equal(task.status, "clarification_requested");
  await reviewProductTask({
    firestore,
    actorUid: "accountant",
    taskId: task.id,
    payload: {
      expected_revision: 2,
      expected_invoice_revision: 2,
      action: "return_to_pending",
      note: "وصل التوضيح",
    },
    idempotencyKey: "clarify-return-1",
    timestamp: now,
    randomUUID,
  });
  task = firestore.document(COLLECTIONS.reviewTasks, task.id);
  assert.equal(task.status, "pending_review");

  const command = () => reviewProductTask({
    firestore,
    actorUid: "accountant",
    taskId: task.id,
    payload: {
      expected_revision: 3,
      expected_invoice_revision: 3,
      action: "link_existing",
      product_id: "product-r-2",
      unit_id: "box",
    },
    idempotencyKey: `concurrent-${Math.random()}`,
    timestamp: now,
    randomUUID,
  });
  const settled = await Promise.allSettled([command(), command()]);
  assert.equal(settled.filter((entry) => entry.status === "fulfilled").length, 1);
  assert.equal(settled.filter((entry) => entry.status === "rejected").length, 1);
});

test("accountants link shared catalog materials independently per branch", async () => {
  const data = seed();
  data.branches["branch-r-2"] = {
    id: "branch-r-2",
    name: "فرع العلامة الثاني",
    brand_id: "brand-r",
    branch_code: "BR2",
  };
  const firestore = new FakeFirestore(data);
  await syncProductBranchAccounting({
    firestore,
    actorUid: "accountant",
    productId: "product-r",
    payload: {
      branch_id: "branch-r",
      accounting_reference: "ACC-R-01",
      notes: "تم الربط في الفرع الأول",
    },
    idempotencyKey: "branch-accounting-01",
    timestamp: now,
    randomUUID: uuidFactory(),
  });
  await syncProductBranchAccounting({
    firestore,
    actorUid: "accountant",
    productId: "product-r",
    payload: {
      branch_id: "branch-r-2",
      accounting_reference: "ACC-R-02",
    },
    idempotencyKey: "branch-accounting-02",
    timestamp: now,
    randomUUID: uuidFactory(),
  });
  const first = firestore.document(
      COLLECTIONS.accountingProfiles, "product-r__branch-r",
  );
  const second = firestore.document(
      COLLECTIONS.accountingProfiles, "product-r__branch-r-2",
  );
  assert.equal(first.sync_state, "synced");
  assert.equal(first.accounting_reference, "ACC-R-01");
  assert.equal(first.branch_id, "branch-r");
  assert.equal(second.sync_state, "synced");
  assert.equal(second.accounting_reference, "ACC-R-02");
  await assert.rejects(() => syncProductBranchAccounting({
    firestore,
    actorUid: "collector",
    productId: "product-r",
    payload: {branch_id: "branch-r", accounting_reference: "NOT-ALLOWED"},
    idempotencyKey: "branch-accounting-03",
    timestamp: now,
    randomUUID: uuidFactory(),
  }));
});

test("accountant creates and synchronizes a catalog product with duplicate prevention", async () => {
  const firestore = new FakeFirestore(seed());
  const {result, randomUUID} = await createInvoice(firestore);
  const invoiceId = result.responseData.invoice_id;
  let task = findTask(firestore, invoiceId);
  const createDecision = {
    expected_revision: 1,
    expected_invoice_revision: 1,
    action: "create_product",
    material_name: "مادة جديدة معتمدة",
    legacy_code: "NEW-01",
    units: [
      {unit_id: "primary", display_value: "حبة", raw_value: "حبه"},
      {unit_id: "unit2", display_value: "علبة", raw_value: "علبة"},
      {unit_id: "unit3", display_value: "كرتون", raw_value: "كرتون"},
    ],
    primary_unit_id: "primary",
    accounting_reference: "MAT-NEW",
  };
  const created = await reviewProductTask({
    firestore,
    actorUid: "accountant",
    taskId: task.id,
    payload: createDecision,
    idempotencyKey: "create-catalog-1",
    timestamp: now,
    randomUUID,
  });
  const productId = created.responseData.product_id;
  const product = firestore.document(COLLECTIONS.products, productId);
  const group = firestore.document(
      COLLECTIONS.groups, `system-group-brand-r-uncategorized`,
  );
  task = firestore.document(COLLECTIONS.reviewTasks, task.id);
  assert.equal(product.name, "مادة جديدة معتمدة");
  assert.equal(product.units.length, 3);
  assert.equal(group.system_key, "uncategorized");
  assert.equal(task.status, "newly_created_material");
  assert.equal(task.original_material_name, "مادة غير مطابقة");
  assert.equal(task.canonical_product_id, productId);
  assert.equal(
      firestore.document(COLLECTIONS.accountingProfiles, productId),
      undefined,
  );

  await reviewProductTask({
    firestore,
    actorUid: "accountant",
    taskId: task.id,
    payload: {
      expected_revision: 2,
      expected_invoice_revision: 2,
      action: "mark_synchronized",
      accounting_reference: "MAT-NEW",
      sync_state: "synced",
    },
    idempotencyKey: "sync-created-1",
    timestamp: now,
    randomUUID,
  });
  assert.equal(
      firestore.document(
          COLLECTIONS.accountingProfiles, `${productId}__branch-r`,
      ).sync_state,
      "synced",
  );
  assert.equal(
      firestore.document(COLLECTIONS.reviewTasks, task.id).status,
      "synchronized",
  );

  const secondPayload = createPayload();
  secondPayload.supplier_invoice_number = "S-200";
  const second = await createPurchaseInvoice({
    firestore,
    actorUid: "collector",
    payload: secondPayload,
    idempotencyKey: "create-second-1",
    timestamp: now,
    randomUUID,
  });
  const secondTask = findTask(firestore, second.responseData.invoice_id);
  await assert.rejects(() => reviewProductTask({
    firestore,
    actorUid: "accountant",
    taskId: secondTask.id,
    payload: createDecision,
    idempotencyKey: "duplicate-catalog-1",
    timestamp: now,
    randomUUID,
  }), (error) => error.code === "catalog-duplicate");
});

async function withServer(firestore, callback) {
  const app = express();
  app.use("/v1/purchase-invoices", express.json({limit: PURCHASE_JSON_LIMIT}));
  app.use(express.json({limit: "16kb"}));
  app.post("/test-global-json-limit", (_request, response) => response.status(204).end());
  app.use("/v1", createPurchaseInvoiceCommandRouter({
    admin: fakeAdmin(),
    firestore,
    now: () => now,
    randomUUID: uuidFactory(),
  }));
  app.use(safeJsonErrorHandler);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await callback(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function post(base, path, body) {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      authorization: "Bearer token-collector",
      "content-type": "application/json",
      "idempotency-key": "payload-boundary-1",
    },
    body: JSON.stringify(body),
  });
}

test("authenticated amendment reads return only the caller's pending decisions", async () => {
  const firestore = new FakeFirestore(seed());
  const {result} = await createInvoice(firestore, "amendment-read-create-1");
  const invoiceId = result.responseData.invoice_id;
  const receiptItems = publicItems(firestore, invoiceId).map((item) => ({
    item_id: item.item_id,
    received_quantity: item.ordered_quantity,
    damaged_quantity: 0,
    missing_quantity: 0,
  }));
  const receipt = await confirmReceipt({
    firestore,
    actorUid: "manager-r",
    invoiceId,
    payload: {expected_revision: 1, items: receiptItems},
    idempotencyKey: "amendment-read-receipt-1",
    timestamp: now,
  });
  const amendment = await createPurchaseAmendment({
    firestore,
    actorUid: "collector",
    invoiceId,
    payload: {
      expected_revision: receipt.responseData.revision,
      reason: "تصحيح بيانات المورد",
      changes: {supplier_name: "مورد مصحح"},
    },
    idempotencyKey: "amendment-read-request-1",
    timestamp: now,
  });
  const amendmentId = amendment.responseData.amendment_id;
  await withServer(firestore, async (base) => {
    const headers = (uid) => ({authorization: `Bearer token-${uid}`});
    const pending = await fetch(
        `${base}/v1/purchase-invoices/amendments/pending`,
        {headers: headers("manager-r")},
    );
    assert.equal(pending.status, 200);
    const pendingBody = await pending.json();
    assert.equal(pendingBody.amendments[0].id, amendmentId);
    assert.equal(
        pendingBody.amendments[0].purchase_number,
        firestore.document(COLLECTIONS.invoices, invoiceId).purchase_number,
    );

    const invoiceDetail = await fetch(
        `${base}/v1/purchase-invoices/${invoiceId}`,
        {headers: headers("manager-r")},
    );
    assert.equal(invoiceDetail.status, 200);
    const invoiceBody = await invoiceDetail.json();
    assert.equal(invoiceBody.invoice.id, invoiceId);
    assert.equal(invoiceBody.items.length, receiptItems.length);
    assert.equal(invoiceBody.invoice.invoice_total, undefined);

    const detail = await fetch(
        `${base}/v1/purchase-invoices/${invoiceId}/amendments/${amendmentId}`,
        {headers: headers("manager-r")},
    );
    assert.equal(detail.status, 200);
    assert.equal((await detail.json()).amendment.invoice_id, invoiceId);

    const otherBranch = await fetch(
        `${base}/v1/purchase-invoices/${invoiceId}/amendments/${amendmentId}`,
        {headers: headers("manager-x")},
    );
    assert.equal(otherBranch.status, 404);
  });
});

test("the purchase route accepts measured 50-item payloads over 16kb and returns safe 413 over 64kb", async () => {
  const data = seed();
  const receivingId = "b".repeat(128);
  data.branches[receivingId] = {
    id: receivingId,
    name: "فرع كبير",
    brand_id: "brand-r",
    branch_code: "BIG",
    branch_manager_id: "manager-r",
  };
  data.users["manager-r"].branchId = receivingId;
  const validBody = {
    receiving_branch_id: receivingId,
    currency: "YER",
    supplier_name: "م".repeat(150),
    supplier_invoice_number: "R".repeat(200),
    supplier_invoice_date: "2026-08-03",
    general_manager_notes: "م".repeat(500),
    items: Array.from({length: 50}, (_, index) => ({
      source_type: "unmatched",
      material_name: fillUtf8Bytes(`${index}-`, 400),
      group_text: "ج".repeat(150),
      unit_text: "و".repeat(50),
      ordered_quantity: 1_000_000_000_000_000,
      line_notes: "ن".repeat(100),
      provisional_unit_price: 1_000_000_000_000_000,
    })),
  };
  const validBytes = Buffer.byteLength(JSON.stringify(validBody), "utf8");
  assert.equal(validBytes, 60_393);
  const paddedBody = (targetBytes) => {
    const base = {...validBody, padding: ""};
    const baseBytes = Buffer.byteLength(JSON.stringify(base), "utf8");
    const paddingBytes = targetBytes - baseBytes;
    assert.ok(paddingBytes >= 0);
    const body = {...base, padding: "x".repeat(paddingBytes)};
    assert.equal(Buffer.byteLength(JSON.stringify(body), "utf8"), targetBytes);
    return body;
  };
  await withServer(new FakeFirestore(data), async (base) => {
    const accepted = await post(base, "/v1/purchase-invoices", validBody);
    assert.equal(accepted.status, 201);
    const globalRejected = await post(base, "/test-global-json-limit", validBody);
    assert.equal(globalRejected.status, 413);
    const atRouteLimit = await post(
        base, "/v1/purchase-invoices", paddedBody(64 * 1024),
    );
    assert.equal(atRouteLimit.status, 400);
    assert.equal((await atRouteLimit.json()).error.code, "invalid-argument");
    const oversized = await post(
        base, "/v1/purchase-invoices", paddedBody((64 * 1024) + 1),
    );
    assert.equal(oversized.status, 413);
    assert.deepEqual(await oversized.json(), {
      error: {code: "payload-too-large", message: "The JSON request exceeds the allowed size."},
    });
  });
});

test("controlled amendment waits for every recorded participant, keeps the invoice authoritative, then applies atomically", async () => {
  const firestore = new FakeFirestore(seed());
  const {result} = await createInvoice(firestore);
  const invoiceId = result.responseData.invoice_id;
  const item = publicItems(firestore, invoiceId)[0];
  const originalInvoice = firestore.document(COLLECTIONS.invoices, invoiceId);
  await firestore.collection(COLLECTIONS.invoices).doc(invoiceId).update({
    status: "pendingAccountingEntry",
    receipt_confirmed_by: "manager-r",
    receipt_confirmed_by_name: "مدير الفرع المستلم",
    receipt_confirmed_at: now,
    history: [...originalInvoice.history,
      {
        action: "purchase_receipt_confirmed",
        message: "تم تأكيد الاستلام.",
        actor_id: "manager-r",
        actor_name: "مدير الفرع المستلم",
        actor_role: "manager",
        timestamp: now,
      },
      {
        action: "purchase_prices_confirmed",
        message: "تم اعتماد الأسعار.",
        actor_id: "accountant",
        actor_name: "المحاسب",
        actor_role: "accountant",
        timestamp: now,
      },
    ],
  });
  const created = await createPurchaseAmendment({
    firestore,
    actorUid: "collector",
    invoiceId,
    payload: {
      expected_revision: 1,
      reason: "Correct supplier reference and protected draft price.",
      changes: {supplier_invoice_number: "S-101"},
      price_items: [{item_id: item.item_id, unit_price: 11}],
    },
    idempotencyKey: "amend-create-0001",
    timestamp: now,
  });
  const amendmentId = created.responseData.amendment_id;
  const pendingInvoice = firestore.document(COLLECTIONS.invoices, invoiceId);
  const publicAmendment = firestore.document(COLLECTIONS.amendments, amendmentId);
  const protectedAmendment = firestore.document(COLLECTIONS.amendmentPrices, amendmentId);
  assert.equal(pendingInvoice.revision, 1);
  assert.equal(pendingInvoice.supplier_invoice_number, "S-100");
  assert.equal(pendingInvoice.open_amendment_id, amendmentId);
  assert.equal(publicAmendment.approvals.length, 1);
  assert.equal(publicAmendment.required_approvers.length, 3);
  assert.doesNotMatch(JSON.stringify(publicAmendment), /unit_price|old_unit_price|new_unit_price|invoice_total/);
  assert.equal(protectedAmendment.price_items[0].new_unit_price, 11);

  const stillPending = await decidePurchaseAmendment({
    firestore,
    actorUid: "manager-r",
    invoiceId,
    amendmentId,
    payload: {expected_revision: 1, decision: "approve"},
    idempotencyKey: "amend-manager-0001",
    timestamp: now,
  });
  assert.equal(stillPending.responseData.amendment_status, "pending");
  assert.equal(firestore.document(COLLECTIONS.invoices, invoiceId).revision, 1);
  assert.equal(firestore.document(COLLECTIONS.amendments, amendmentId).approvals.length, 2);

  const applied = await decidePurchaseAmendment({
    firestore,
    actorUid: "accountant",
    invoiceId,
    amendmentId,
    payload: {expected_revision: 1, decision: "approve"},
    idempotencyKey: "amend-accountant-0001",
    timestamp: now,
  });
  const amendedInvoice = firestore.document(COLLECTIONS.invoices, invoiceId);
  assert.equal(applied.responseData.amendment_status, "applied");
  assert.equal(amendedInvoice.revision, 2);
  assert.equal(amendedInvoice.supplier_invoice_number, "S-101");
  assert.equal(amendedInvoice.open_amendment_id, "");
  assert.equal(firestore.document(COLLECTIONS.amendments, amendmentId).status, "applied");
  assert.equal(
      firestore.document(COLLECTIONS.prices, invoiceId).provisional_items
          .find((entry) => entry.item_id === item.item_id).unit_price,
      11,
  );
  assert.ok(
      firestore.documents(COLLECTIONS.events)
          .some((event) => event.action === "purchase_amendment_applied" && event.revision === 2),
  );
});

test("pre-receipt amendment atomically replaces a canonical purchase line without leaking prices", async () => {
  const firestore = new FakeFirestore(seed());
  const {result} = await createInvoice(firestore);
  const invoiceId = result.responseData.invoice_id;
  const original = publicItems(firestore, invoiceId)[0];
  const created = await createPurchaseAmendment({
    firestore,
    actorUid: "collector",
    invoiceId,
    payload: {
      expected_revision: 1,
      reason: "Correct the selected catalog material before receipt.",
      changes: {},
      item_changes: [{
        item_id: original.item_id,
        product_id: "product-r-2",
        unit_id: "box",
        ordered_quantity: 7,
        line_notes: "Corrected before receipt",
      }],
    },
    idempotencyKey: "amend-item-create-0001",
    timestamp: now,
  });
  const amendmentId = created.responseData.amendment_id;
  const publicAmendment = firestore.document(COLLECTIONS.amendments, amendmentId);
  const amendmentItem = firestore.document(
      `${COLLECTIONS.amendments}/${amendmentId}/items`, original.item_id,
  );
  assert.equal(publicAmendment.has_item_changes, true);
  assert.equal(publicAmendment.item_change_count, 1);
  assert.match(publicAmendment.item_change_digest, /^[a-f0-9]{64}$/);
  assert.equal(amendmentItem.before.product_id, "product-r");
  assert.equal(amendmentItem.after.product_id, "product-r-2");
  assert.equal(amendmentItem.after.unit_id, "box");
  assert.equal(amendmentItem.after.ordered_quantity, 7);
  assert.doesNotMatch(JSON.stringify(amendmentItem), /unit_price|invoice_total/);
  assert.equal(publicItems(firestore, invoiceId)[0].canonical_product_id, "product-r");

  await decidePurchaseAmendment({
    firestore, actorUid: "collector", invoiceId, amendmentId,
    payload: {expected_revision: 1, decision: "apply"},
    idempotencyKey: "amend-item-apply-0001", timestamp: now,
  });

  const invoice = firestore.document(COLLECTIONS.invoices, invoiceId);
  const amendedItem = publicItems(firestore, invoiceId)[0];
  const protectedPrice = firestore.document(COLLECTIONS.prices, invoiceId);
  assert.equal(invoice.revision, 2);
  assert.equal(amendedItem.canonical_product_id, "product-r-2");
  assert.equal(amendedItem.canonical_product_version, 2);
  assert.equal(amendedItem.canonical_unit_id, "box");
  assert.equal(amendedItem.ordered_quantity, 7);
  assert.equal(amendedItem.line_notes, "Corrected before receipt");
  assert.equal(protectedPrice.item_digest, invoice.item_digest);
  assert.equal(
      protectedPrice.provisional_items.some((item) => item.item_id === original.item_id),
      false,
  );
});

test("approved amendment can remove and add catalog materials atomically", async () => {
  const firestore = new FakeFirestore(seed());
  const {result} = await createInvoice(firestore, "create-item-add-remove-0001");
  const invoiceId = result.responseData.invoice_id;
  const original = publicItems(firestore, invoiceId)[0];
  const created = await createPurchaseAmendment({
    firestore,
    actorUid: "collector",
    invoiceId,
    payload: {
      expected_revision: 1,
      reason: "Replace the ordered material.",
      changes: {},
      item_changes: [
        {operation: "remove", item_id: original.item_id},
        {
          operation: "add",
          product_id: "product-r-2",
          unit_id: "box",
          ordered_quantity: 4,
          line_notes: "Added by approved amendment",
          sale_unit_price: 33,
        },
      ],
    },
    idempotencyKey: "amend-item-add-remove-0001",
    timestamp: now,
  });
  const amendmentId = created.responseData.amendment_id;
  const amendmentItems = firestore.documents(
      `${COLLECTIONS.amendments}/${amendmentId}/items`,
  );
  assert.equal(amendmentItems.length, 2);
  assert.ok(amendmentItems.some((item) => item.operation === "remove" && item.after === null));
  assert.ok(amendmentItems.some((item) => item.operation === "add" && item.before === null));
  const addedProposal = amendmentItems.find((item) => item.operation === "add");
  const amendmentView = await readPurchaseAmendmentView({firestore, actorUid: "manager-r", invoiceId, amendmentId});
  assert.equal(amendmentView.sale_price_changes[0].material_name, "مادة مطابقة");
  assert.equal(amendmentView.sale_price_changes[0].after, 33);
  assert.doesNotMatch(JSON.stringify(addedProposal), /sale_unit_price/);

  await decidePurchaseAmendment({
    firestore, actorUid: "collector", invoiceId, amendmentId,
    payload: {expected_revision: 1, decision: "apply"},
    idempotencyKey: "amend-item-add-remove-apply-0001", timestamp: now,
  });
  const invoice = firestore.document(COLLECTIONS.invoices, invoiceId);
  const items = publicItems(firestore, invoiceId);
  const added = items.find((item) => item.canonical_product_id === "product-r-2");
  assert.equal(invoice.item_count, 2);
  assert.equal(items.length, 2);
  assert.equal(items.some((item) => item.item_id === original.item_id), false);
  assert.equal(added?.canonical_unit_id, "box");
  assert.equal(added?.ordered_quantity, 4);
  assert.equal(added?.line_notes, "Added by approved amendment");
  assert.equal(firestore.document(COLLECTIONS.prices, invoiceId).item_count, 2);
  assert.deepEqual(firestore.document(COLLECTIONS.prices, invoiceId).sale_prices,
      [{item_id: added.item_id, unit_price: 33}]);
});

test("header-only amendments remain available through every pre-final purchase state", async () => {
  for (const status of ["pendingReceiverReview", "pendingPriceEntry", "pendingAccountingEntry"]) {
    const firestore = new FakeFirestore(seed());
    const {result} = await createInvoice(firestore, `create-${status}`);
    const invoiceId = result.responseData.invoice_id;
    await firestore.collection(COLLECTIONS.invoices).doc(invoiceId).update({status});
    const created = await createPurchaseAmendment({
      firestore,
      actorUid: "collector",
      invoiceId,
      payload: {
        expected_revision: 1,
        reason: `Correct supplier reference during ${status}.`,
        changes: {supplier_invoice_number: `S-${status}`},
      },
      idempotencyKey: `amend-stage-${status}`,
      timestamp: now,
    });
    assert.equal(created.statusCode, 201);
    await decidePurchaseAmendment({
      firestore, actorUid: "collector", invoiceId,
      amendmentId: created.responseData.amendment_id,
      payload: {expected_revision: 1, decision: "apply"},
      idempotencyKey: `amend-stage-apply-${status}`, timestamp: now,
    });
    const invoice = firestore.document(COLLECTIONS.invoices, invoiceId);
    assert.equal(invoice.status, status);
    assert.equal(invoice.revision, 2);
    assert.equal(invoice.supplier_invoice_number, `S-${status}`);
  }
});

test("item amendments remain available through every pre-final purchase state", async () => {
  for (const status of ["pendingReceiverReview", "pendingPriceEntry", "pendingAccountingEntry"]) {
    const firestore = new FakeFirestore(seed());
    const {result} = await createInvoice(firestore, `item-stage-${status}`);
    const invoiceId = result.responseData.invoice_id;
    const item = publicItems(firestore, invoiceId)[0];
    await firestore.collection(COLLECTIONS.invoices).doc(invoiceId).update({status});
    const created = await createPurchaseAmendment({
      firestore,
      actorUid: "collector",
      invoiceId,
      payload: {
        expected_revision: 1,
        reason: `Correct the line during ${status}.`,
        changes: {},
        item_changes: [{item_id: item.item_id, ordered_quantity: 9}],
      },
      idempotencyKey: `amend-item-${status}`,
      timestamp: now,
    });
    await decidePurchaseAmendment({
      firestore,
      actorUid: "collector",
      invoiceId,
      amendmentId: created.responseData.amendment_id,
      payload: {expected_revision: 1, decision: "apply"},
      idempotencyKey: `amend-item-apply-${status}`,
      timestamp: now,
    });
    const invoice = firestore.document(COLLECTIONS.invoices, invoiceId);
    assert.equal(invoice.status, status);
    assert.equal(publicItems(firestore, invoiceId)[0].ordered_quantity, 9);
  }
});

test("amendment rejection, stale versions, duplicate approvals, unauthorized actors, and posted invoices fail closed", async () => {
  const firestore = new FakeFirestore(seed());
  const {result} = await createInvoice(firestore);
  const invoiceId = result.responseData.invoice_id;
  const originalInvoice = firestore.document(COLLECTIONS.invoices, invoiceId);
  await firestore.collection(COLLECTIONS.invoices).doc(invoiceId).update({
    status: "pendingPriceEntry",
    receipt_confirmed_by: "manager-r",
    receipt_confirmed_by_name: "مدير الفرع المستلم",
    receipt_confirmed_at: now,
    history: [...originalInvoice.history, {
      action: "purchase_receipt_confirmed",
      message: "تم تأكيد الاستلام.",
      actor_id: "manager-r",
      actor_name: "مدير الفرع المستلم",
      actor_role: "manager",
      timestamp: now,
    }],
  });
  await assert.rejects(
      () => createPurchaseAmendment({
        firestore,
        actorUid: "manager-x",
        invoiceId,
        payload: {
          expected_revision: 1,
          reason: "not a recorded participant",
          changes: {supplier_invoice_number: "S-101"},
        },
        idempotencyKey: "amend-unauthorized-1",
        timestamp: now,
      }),
      (error) => error.code === "forbidden",
  );
  await assert.rejects(
      () => createPurchaseAmendment({
        firestore,
        actorUid: "collector",
        invoiceId,
        payload: {
          expected_revision: 2,
          reason: "stale",
          changes: {supplier_invoice_number: "S-101"},
        },
        idempotencyKey: "amend-stale-0001",
        timestamp: now,
      }),
      (error) => error.code === "stale-revision",
  );
  const created = await createPurchaseAmendment({
    firestore,
    actorUid: "collector",
    invoiceId,
    payload: {
      expected_revision: 1,
      reason: "Correct a public reference.",
      changes: {supplier_invoice_number: "S-101"},
    },
    idempotencyKey: "amend-reject-0001",
    timestamp: now,
  });
  const amendmentId = created.responseData.amendment_id;
  await assert.rejects(
      () => decidePurchaseAmendment({
        firestore,
        actorUid: "collector",
        invoiceId,
        amendmentId,
        payload: {expected_revision: 1, decision: "approve"},
        idempotencyKey: "amend-duplicate-1",
        timestamp: now,
      }),
      (error) => error.code === "duplicate-amendment-approval",
  );
  await decidePurchaseAmendment({
    firestore,
    actorUid: "manager-r",
    invoiceId,
    amendmentId,
    payload: {expected_revision: 1, decision: "reject", reason: "Incorrect request."},
    idempotencyKey: "amend-reject-manager",
    timestamp: now,
  });
  const invoice = firestore.document(COLLECTIONS.invoices, invoiceId);
  assert.equal(invoice.supplier_invoice_number, "S-100");
  assert.equal(invoice.revision, 1);
  assert.equal(invoice.open_amendment_id, "");
  assert.equal(firestore.document(COLLECTIONS.amendments, amendmentId).status, "rejected");
  await firestore.collection(COLLECTIONS.invoices).doc(invoiceId).update({
    status: "postedToAccounting",
  });
  await assert.rejects(
      () => createPurchaseAmendment({
        firestore,
        actorUid: "collector",
        invoiceId,
        payload: {
          expected_revision: 1,
          reason: "must use correction",
          changes: {supplier_invoice_number: "S-102"},
        },
        idempotencyKey: "amend-posted-0001",
        timestamp: now,
      }),
      (error) => error.code === "posted-invoice-amendment-blocked",
  );
});
