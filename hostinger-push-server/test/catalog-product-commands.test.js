const assert = require("node:assert/strict");
const test = require("node:test");

const {
  validateCatalogProductPayload,
  updateCatalogProduct,
} = require("../purchase-invoice-commands");
const {FakeFirestore} = require("./support/fake-firestore");

function units(count) {
  return Array.from({length: count}, (_, index) => ({
    unit_id: index === 0 ? "primary" : `unit_${index + 1}`,
    display_value: `وحدة ${index + 1}`,
    raw_value: `وحدة ${index + 1}`,
    base_unit_factor: index === 0 ? 1 : index + 1,
  }));
}

function payload(overrides = {}) {
  return {
    brand_id: "brand-r",
    group_id: "group-r",
    name: "مادة اختبار",
    units: units(1),
    primary_unit_id: "primary",
    source_metadata: {source_profile: "manual"},
    ...overrides,
  };
}

test("trusted catalog command accepts fifty dynamic units", () => {
  const result = validateCatalogProductPayload(payload({units: units(50)}), {
    mode: "create",
  });
  assert.equal(result.units.length, 50);
  assert.equal(result.primary_unit_id, "primary");
});

test("trusted catalog command rejects a fifty-first unit and invalid primary factor", () => {
  assert.throws(
      () => validateCatalogProductPayload(payload({units: units(51)}), {mode: "create"}),
      {code: "invalid-catalog-product"},
  );
  assert.throws(
      () => validateCatalogProductPayload(payload({
        units: [{...units(1)[0], base_unit_factor: 2}],
      }), {mode: "create"}),
      {code: "invalid-catalog-product"},
  );
});

test("trusted catalog command rejects price fields nested inside a unit", () => {
  assert.throws(
      () => validateCatalogProductPayload(payload({
        units: [{...units(1)[0], price: 500}],
      }), {mode: "create"}),
      {code: "invalid-catalog-product"},
  );
  assert.throws(
      () => validateCatalogProductPayload(payload({
        source_metadata: {source_profile: "manual", nested: {cost: 5}},
      }), {mode: "create"}),
      {code: "invalid-catalog-product"},
  );
});

test("adding a unit preserves imported source metadata regardless of field order", async () => {
  const original = {source_profile: "import", source_row: 58, raw_primary_unit: "علبة"};
  const firestore = new FakeFirestore({
    users: {collector: {name: "المدير", role: "collector", isActive: true}},
    product_groups: {"group-r": {brand_id: "brand-r", active: true}},
    products: {"product-r": {
      id: "product-r", brand_id: "brand-r", group_id: "group-r", name: "بخور",
      active: true, version: 1, units: units(1), source_metadata: original,
    }},
  });
  const update = {
    group_id: "group-r", name: "بخور", units: units(2), primary_unit_id: "primary",
    source_metadata: {raw_primary_unit: "علبة", source_row: 58, source_profile: "import"},
  };
  const execute = (body, key) => updateCatalogProduct({
    firestore, actorUid: "collector", productId: "product-r", payload: body,
    idempotencyKey: key, timestamp: new Date("2026-12-08T10:00:00Z"), randomUUID: () => key,
  });
  await execute(update, "add-unit-0001");
  assert.equal(firestore.document("products", "product-r").units.length, 2);
  assert.deepEqual(firestore.document("products", "product-r").source_metadata, original);
  await assert.rejects(
      () => execute({...update, source_metadata: {...update.source_metadata, source_row: 59}}, "alter-source-0001"),
      {code: "catalog-provenance-immutable"},
  );
});
