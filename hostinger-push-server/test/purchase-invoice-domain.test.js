const assert = require("node:assert/strict");
const test = require("node:test");

const {
  MAX_ITEMS,
  MAX_CATALOG_UNITS,
  PurchaseCommandError,
  normalizeCatalogText,
  productPriceLatestKey,
  purchaseItemDigest,
  validateAmendmentCreatePayload,
  validateCreatePayload,
  validateCatalogPricePayload,
  validateBranchAccountingSyncPayload,
  validatePostingPayload,
  validatePricingPayload,
  validateReceiptPayload,
  validateReviewPayload,
} = require("../purchase-invoice-domain");

function fillUtf8Bytes(prefix, maximumBytes, character = "م") {
  const prefixBytes = Buffer.byteLength(prefix, "utf8");
  const characterBytes = Buffer.byteLength(character, "utf8");
  const count = Math.floor((maximumBytes - prefixBytes) / characterBytes);
  const remainder = maximumBytes - prefixBytes - (count * characterBytes);
  return `${prefix}${character.repeat(count)}${"x".repeat(remainder)}`;
}

test("branch accounting synchronization requires a branch and its reference", () => {
  assert.deepEqual(
      validateBranchAccountingSyncPayload({
        branch_id: "branch-r",
        accounting_reference: " ACC-101 ",
        notes: " تم الربط ",
      }),
      {
        branch_id: "branch-r",
        accounting_reference: "ACC-101",
        notes: "تم الربط",
      },
  );
  assert.throws(
      () => validateBranchAccountingSyncPayload({branch_id: "branch-r"}),
      PurchaseCommandError,
  );
});

test("purchase creation accepts catalog, unmatched, optional supplier fields, and provisional prices", () => {
  const result = validateCreatePayload({
    receiving_branch_id: "branch-r",
    currency: "yer",
    supplier_name: " مورد ",
    supplier_invoice_number: " INV-1 ",
    supplier_invoice_date: "2026-08-03",
    items: [
      {
        source_type: "catalog",
        product_id: "product-1",
        unit_id: "primary",
        ordered_quantity: 2,
        provisional_unit_price: 10,
      },
      {
        source_type: "unmatched",
        material_name: "مادة جديدة",
        group_text: "",
        unit_text: "حبة",
        ordered_quantity: 1,
      },
    ],
  });
  assert.equal(result.currency, "YER");
  assert.equal(result.supplier_name, "مورد");
  assert.equal(result.items[1].group_text, "");
  assert.equal(result.items[0].provisional_unit_price, 10);
});

test("unmatched materials retain dynamic unit conversions for catalog review", () => {
  const result = validateCreatePayload({
    receiving_branch_id: "branch-r",
    currency: "YER",
    items: [{
      source_type: "unmatched",
      material_name: "مادة جديدة",
      group_text: "عطور",
      unit_text: "كرتون",
      suggested_units: [
        {unit_id: "primary", display_value: "حبة", raw_value: "حبة", base_unit_factor: 1},
        {unit_id: "unit_2", display_value: "كرتون", raw_value: "كرتون", base_unit_factor: 12},
      ],
      ordered_quantity: 2,
    }],
  });
  assert.equal(result.items[0].suggested_units[1].base_unit_factor, 12);
  assert.throws(() => validateCreatePayload({
    receiving_branch_id: "branch-r",
    currency: "YER",
    items: [{
      source_type: "unmatched",
      material_name: "مادة جديدة",
      unit_text: "كرتون",
      suggested_units: [
        {unit_id: "primary", display_value: "حبة", raw_value: "حبة", base_unit_factor: 2},
      ],
      ordered_quantity: 1,
    }],
  }), (error) => error instanceof PurchaseCommandError &&
    error.code === "purchase-unmatched-units-invalid");
});

test("purchase creation validates closed source-specific schemas and duplicate selections", () => {
  assert.throws(() => validateCreatePayload({
    receiving_branch_id: "branch-r",
    currency: "YER",
    purchase_number: "PUR-9999",
    items: [{source_type: "catalog", product_id: "product-1", unit_id: "primary", ordered_quantity: 1}],
  }), (error) => error instanceof PurchaseCommandError && error.code === "invalid-argument");
  assert.throws(() => validateCreatePayload({
    receiving_branch_id: "branch-r",
    currency: "YER",
    items: [{
      source_type: "catalog",
      product_id: "product-1",
      unit_id: "primary",
      material_name: "forbidden",
      ordered_quantity: 1,
    }],
  }), (error) => error instanceof PurchaseCommandError && error.code === "invalid-argument");
  assert.throws(() => validateCreatePayload({
    receiving_branch_id: "branch-r",
    currency: "YER",
    items: [
      {source_type: "catalog", product_id: "product-1", unit_id: "primary", ordered_quantity: 1},
      {source_type: "catalog", product_id: "product-1", unit_id: "primary", ordered_quantity: 2},
    ],
  }), (error) => error.code === "duplicate-item");
  assert.throws(() => validateCreatePayload({
    receiving_branch_id: "branch-r",
    currency: "YER",
    items: Array.from({length: MAX_ITEMS + 1}, (_, index) => ({
      source_type: "catalog",
      product_id: `product-${index}`,
      unit_id: "primary",
      ordered_quantity: 1,
    })),
  }), (error) => error.code === "purchase-items-invalid");
});

test("purchase creation returns safe field-specific validation codes", () => {
  const base = {
    receiving_branch_id: "branch-r",
    currency: "SAR",
    items: [{source_type: "catalog", product_id: "product-1", unit_id: "primary", ordered_quantity: 1}],
  };
  assert.throws(() => validateCreatePayload({...base, receiving_branch_id: ""}),
      (error) => error.code === "receiving-branch-invalid");
  assert.throws(() => validateCreatePayload({...base, currency: "EUR"}),
      (error) => error.code === "currency-invalid");
  assert.throws(() => validateCreatePayload({...base, items: [{...base.items[0], product_id: ""}]}),
      (error) => error.code === "purchase-product-invalid");
  assert.throws(() => validateCreatePayload({...base, items: [{...base.items[0], unit_id: ""}]}),
      (error) => error.code === "purchase-unit-invalid");
  assert.throws(() => validateCreatePayload({...base, items: [{...base.items[0], ordered_quantity: 0}]}),
      (error) => error.code === "purchase-quantity-invalid");
  assert.throws(() => validateCreatePayload({...base, items: [{...base.items[0], provisional_unit_price: -1}]}),
      (error) => error.code === "purchase-price-invalid");
});

test("receipt, pricing, posting override, and review payloads are closed", () => {
  assert.deepEqual(validateCatalogPricePayload({
    product_id: "product-1",
    unit_id: "primary",
    currency: "sar",
    price: 45,
  }), {
    product_id: "product-1",
    unit_id: "primary",
    currency: "SAR",
    price: 45,
  });
  assert.throws(() => validateCatalogPricePayload({
    product_id: "product-1",
    unit_id: "primary",
    currency: "SAR",
    price: -1,
  }), (error) => error.code === "invalid-argument");
  assert.equal(validateReceiptPayload({
    expected_revision: 1,
    items: [{item_id: "item-1", received_quantity: 1}],
  }).items[0].missing_quantity, 0);
  assert.equal(validatePricingPayload({
    expected_revision: 2,
    items: [{item_id: "item-1", unit_price: 0}],
  }).items[0].unit_price, 0);
  assert.throws(() => validatePostingPayload({
    expected_revision: 3,
    accounting_reference: "A-1",
    override_unresolved_materials: true,
  }), (error) => error.code === "override-reason-required");
  assert.equal(validatePostingPayload({
    expected_revision: 3,
    accounting_reference: "A-1",
    override_unresolved_materials: true,
    override_reason: "استثناء معتمد",
  }).override_unresolved_materials, true);
  assert.equal(validateReviewPayload({
    expected_revision: 1,
    expected_invoice_revision: 2,
    action: "link_existing",
    product_id: "product-1",
    unit_id: "primary",
  }).action, "link_existing");
  assert.equal(validateReviewPayload({
    expected_revision: 2,
    expected_invoice_revision: 3,
    action: "mark_synchronized",
    sync_state: "synced",
  }).sync_state, "synced");
  assert.throws(() => validateReviewPayload({
    expected_revision: 2,
    expected_invoice_revision: 3,
    action: "mark_synchronized",
    sync_state: "synchronized",
  }), (error) => error.code === "invalid-argument");
});

test("pre-receipt item amendment payloads preserve an explicit blank note and reject null", () => {
  const base = {
    expected_revision: 1,
    reason: "Correct canonical line",
    item_changes: [{item_id: "item-1", ordered_quantity: 3, line_notes: ""}],
  };
  assert.deepEqual(validateAmendmentCreatePayload(base).item_changes, [{
    item_id: "item-1", ordered_quantity: 3, line_notes: "",
  }]);
  assert.throws(
      () => validateAmendmentCreatePayload({
        ...base,
        item_changes: [{item_id: "item-1", line_notes: null}],
      }),
      (error) => error.code === "invalid-argument",
  );
});

test("amendments validate an explicitly selected invoice currency", () => {
  const amendment = validateAmendmentCreatePayload({
    expected_revision: 1,
    reason: "Correct invoice currency",
    currency: "sar",
  });
  assert.equal(amendment.changes.currency, "SAR");
  assert.throws(() => validateAmendmentCreatePayload({
    expected_revision: 1,
    reason: "Unsupported currency",
    currency: "EUR",
  }), (error) => error.code === "invalid-argument");
});

test("sale amendment values allow removal and added-item prices but reject invalid values", () => {
  const value = validateAmendmentCreatePayload({expected_revision: 1, reason: "update sale price",
    sale_price_items: [{item_id: "old", unit_price: null}],
    item_changes: [{operation: "add", product_id: "p", unit_id: "u", ordered_quantity: 2, sale_unit_price: 20}],
  });
  assert.equal(value.sale_price_items[0].unit_price, null);
  assert.equal(value.item_changes[0].sale_unit_price, 20);
  assert.throws(() => validateAmendmentCreatePayload({expected_revision: 1, reason: "bad",
    sale_price_items: [{item_id: "old", unit_price: -1}]}));
});

test("review product validation supports the bounded dynamic catalog unit limit", () => {
  const units = Array.from({length: MAX_CATALOG_UNITS}, (_, index) => ({
    unit_id: index === 0 ? "primary" : `unit_${index + 1}`,
    display_value: `Unit ${index + 1}`,
    raw_value: `Unit ${index + 1}`,
    base_unit_factor: index === 0 ? 1 : 12,
  }));
  assert.equal(validateReviewPayload({
    expected_revision: 1,
    expected_invoice_revision: 1,
    action: "create_product",
    material_name: "New product",
    primary_unit_id: "primary",
    units,
  }).units.length, MAX_CATALOG_UNITS);
  assert.throws(() => validateReviewPayload({
    expected_revision: 1,
    expected_invoice_revision: 1,
    action: "create_product",
    material_name: "Too many units",
    primary_unit_id: "primary",
    units: [...units, {
      unit_id: "unit_4", display_value: "Unit 4", raw_value: "Unit 4",
    }],
  }), (error) => error.code === "invalid-argument");
});

test("catalog normalization, price key, and item digest stay deterministic", () => {
  assert.equal(normalizeCatalogText("  أَصــناف   جديدة "), "اصناف جديدة");
  const expected = Buffer.from("brand\u001fproduct\u001fprimary\u001fYER", "utf8")
      .toString("base64url");
  assert.equal(productPriceLatestKey({
    brandId: "brand", productId: "product", unitId: "primary", currency: "YER",
  }), expected);
  const item = {
    item_id: "item-1",
    line_number: 1,
    source_type: "unmatched",
    original_material_name: "مادة",
    original_group_text: "",
    original_unit_text: "حبة",
    review_status: "pending_review",
    ordered_quantity: 1,
  };
  assert.equal(purchaseItemDigest([item]), purchaseItemDigest([{...item}]));
  assert.notEqual(
      purchaseItemDigest([item]),
      purchaseItemDigest([{...item, review_status: "linked_material"}]),
  );
});

test("measured maximum valid purchase creation fits only the route-specific 64kb parser", () => {
  const body = {
    receiving_branch_id: "b".repeat(128),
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
  const bytes = Buffer.byteLength(JSON.stringify(body), "utf8");
  assert.equal(bytes, 60_393);
  assert.ok(bytes > 16 * 1024, `expected ${bytes} > 16kb`);
  assert.ok(bytes < 64 * 1024, `expected ${bytes} < 64kb`);
  assert.equal(validateCreatePayload(body).items.length, 50);
});
