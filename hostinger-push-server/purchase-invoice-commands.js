const crypto = require("node:crypto");
const {isDeepStrictEqual} = require("node:util");
const express = require("express");
const {buildNotificationDocument, closeOpenTasks} = require("./notification-task-policy");

const {
  PurchaseCommandError,
  SUPPORTED_CURRENCIES,
  canonicalRequestHash,
  compact,
  deterministicDocumentId,
  documentId,
  normalizeCatalogText,
  normalizeLegacyCode,
  productPriceLatestKey,
  productUniqueKeyId,
  publicError,
  purchaseItemDigest,
  uncategorizedGroupId,
  validateCreatePayload,
  validateCatalogPricePayload,
  validateAmendmentCreatePayload,
  validateAmendmentDecisionPayload,
  validateIdempotencyKey,
  validatePostingPayload,
  validatePricingPayload,
  validateReceiptPayload,
  validateBranchAccountingSyncPayload,
  validateReviewPayload,
} = require("./purchase-invoice-domain");

const COLLECTIONS = Object.freeze({
  users: "users",
  branches: "branches",
  brands: "brands",
  products: "products",
  groups: "product_groups",
  uniqueProductKeys: "product_unique_keys",
  productAudits: "product_audit_events",
  accountingProfiles: "product_accounting_profiles",
  invoices: "purchase_invoices",
  events: "purchase_invoice_events",
  prices: "purchase_invoice_prices",
  amendments: "purchase_invoice_amendments",
  amendmentPrices: "purchase_invoice_amendment_prices",
  amendmentItems: "items",
  reviewTasks: "product_review_tasks",
  commands: "purchase_invoice_commands",
  counters: "purchase_invoice_counters",
  supplierKeys: "purchase_invoice_unique_keys",
  priceLatest: "product_price_latest",
  priceHistory: "product_price_history",
  notifications: "notifications",
});

const STATUS = Object.freeze({
  pendingReceiverReview: "pendingReceiverReview",
  pendingPriceEntry: "pendingPriceEntry",
  pendingAccountingEntry: "pendingAccountingEntry",
  postedToAccounting: "postedToAccounting",
});

const AMENDABLE_STATUSES = new Set([
  STATUS.pendingReceiverReview,
  STATUS.pendingPriceEntry,
  STATUS.pendingAccountingEntry,
]);

const REVIEW_STATUS = Object.freeze({
  notRequired: "not_required",
  pending: "pending_review",
  clarification: "clarification_requested",
  rejected: "rejected_material",
  linked: "linked_material",
  created: "newly_created_material",
  synchronized: "synchronized",
});

const PURCHASE_JSON_LIMIT = "64kb";
const ITEMS_SUBCOLLECTION = "items";
const OPERATIONAL_ROLES = new Set(["manager", "collector", "accountant", "admin"]);
const INITIAL_PRICING_MODE = "initial_purchase";
const PRICE_SOURCE = Object.freeze({
  purchaseInvoice: "purchase_invoice",
  catalogManual: "catalog_manual",
});

const HEADER_KEYS = new Set([
  "id", "schema_version", "workflow_version", "workflow_identity", "status", "revision",
  "purchase_number", "receiving_branch_id", "receiving_branch_name", "receiving_branch_type", "receiving_brand_id",
  "branch_ids", "item_count", "item_digest", "currency", "supplier_name",
  "supplier_invoice_number", "supplier_invoice_date", "general_manager_notes", "receiver_notes",
  "created_by", "created_by_name", "created_by_role", "created_at", "receipt_confirmed_by",
  "receipt_confirmed_by_name", "receipt_confirmed_at", "posted_by", "posted_by_name",
  "posted_at", "posted_with_unresolved_override", "last_updated", "history",
  "open_amendment_id", "open_amendment_status",
]);

const ITEM_KEYS = new Set([
  "id", "invoice_id", "schema_version", "workflow_version", "workflow_identity",
  "invoice_revision", "branch_ids", "receiving_branch_id", "receiving_brand_id", "line_number",
  "item_id", "source_type", "original_material_name", "original_group_text", "original_unit_text",
  "canonical_product_id", "canonical_product_version", "canonical_product_name",
  "canonical_product_legacy_code", "canonical_group_id", "canonical_group_name",
  "canonical_group_legacy_code", "canonical_unit_id", "canonical_unit_value",
  "canonical_unit_raw_value", "review_task_id", "review_status", "ordered_quantity", "line_notes",
  "received_quantity", "damaged_quantity", "missing_quantity", "discrepancy_notes",
]);

const HISTORY_KEYS = new Set([
  "action", "message", "actor_id", "actor_name", "actor_role", "timestamp",
]);

const PROTECTED_PRICE_KEYS = new Set([
  "id", "invoice_id", "invoice_revision", "pricing_revision", "pricing_state", "item_count",
  "item_digest", "currency", "pricing_mode", "provisional_items", "items", "invoice_total", "pricing_notes",
  "confirmed_by", "confirmed_by_name", "confirmed_by_role", "confirmed_at", "locked", "sale_prices",
  "locked_by", "locked_by_name", "locked_at", "locked_invoice_revision",
  "accounting_reference", "accountant_notes", "posting_override",
]);

function bearerToken(request) {
  return (request.get("authorization") || "").match(/^Bearer\s+(.+)$/i)?.[1];
}

function isOperationalProfile(profile) {
  return profile && profile.isActive !== false && profile.mustChangePassword !== true &&
    OPERATIONAL_ROLES.has(String(profile.role || ""));
}

function actorFromProfile(uid, profile) {
  return {
    uid,
    name: bounded(profile.name, uid, 200),
    role: String(profile.role || ""),
    branchId: String(profile.branchId || "").trim(),
  };
}

function bounded(value, fallback, maximumCharacters) {
  const clean = String(value || "").trim();
  return (clean || String(fallback)).slice(0, maximumCharacters);
}

function timestampFor(admin, now) {
  return admin.firestore.Timestamp.fromDate(now());
}

function hasOnlyKeys(value, keys) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every((key) => keys.has(key));
}

function eventData(action, message, actor, timestamp) {
  return {
    action,
    message,
    actor_id: actor.uid,
    actor_name: actor.name,
    actor_role: actor.role,
    timestamp,
  };
}

function historyWithEvent(invoice, event) {
  if (!Array.isArray(invoice.history) ||
      invoice.history.some((entry) => !hasOnlyKeys(entry, HISTORY_KEYS))) {
    throw new PurchaseCommandError("invoice-malformed", 409, "Invoice history is invalid.");
  }
  // The public header is intentionally bounded for Rules-compatible direct
  // reads. The complete immutable sequence remains in purchase_invoice_events.
  return [...invoice.history, event].slice(-8);
}

function activeDocument(data) {
  return data && data.active !== false && data.isActive !== false && data.is_active !== false;
}

function cleanBranch(snapshot, branchId, {requireCode = false} = {}) {
  if (!snapshot.exists || !activeDocument(snapshot.data())) {
    throw new PurchaseCommandError("branch-not-found", 404, "The receiving branch is unavailable.");
  }
  const data = snapshot.data();
  if (String(data.branch_type || "").trim() === "main") {
    throw new PurchaseCommandError("branch-not-found", 404, "The receiving branch is unavailable.");
  }
  const brandId = String(data.brand_id || "").trim();
  if (!brandId) {
    throw new PurchaseCommandError("branch-brand-missing", 409, "The branch brand is missing.");
  }
  const branchCode = String(data.branch_code || "").trim().toUpperCase();
  // Branch codes were introduced after some purchase invoices had already
  // been created. They are needed to allocate a new branch-scoped number,
  // but must not block a later action on a historical invoice.
  if (requireCode && (!branchCode || !/^[A-Z0-9_-]{2,12}$/.test(branchCode))) {
    throw new PurchaseCommandError("branch-code-missing", 409, "The receiving branch code is invalid.");
  }
  return {id: branchId, name: bounded(data.name, branchId, 200), brandId, branchCode, data};
}

function requireBrand(snapshot, brandId) {
  if (!snapshot.exists || !activeDocument(snapshot.data()) ||
      (snapshot.data()?.id !== undefined && snapshot.data().id !== brandId)) {
    throw new PurchaseCommandError("branch-brand-invalid", 409, "The branch brand is invalid.");
  }
}

function catalogUnit(product, unitId) {
  if (!Array.isArray(product?.units)) return null;
  return product.units.find((unit) => unit && String(unit.unit_id || "") === unitId) || null;
}

function catalogSnapshot(product, group, unit, brandId) {
  if (!product || product.active !== true || product.brand_id !== brandId ||
      !Number.isSafeInteger(product.version) || product.version < 1 ||
      !group || group.active !== true || group.brand_id !== brandId ||
      !unit || unit.active === false) {
    throw new PurchaseCommandError("catalog-snapshot-invalid", 409, "A catalog selection is invalid.");
  }
  const required = [product.name, group.name, unit.display_value, unit.raw_value || unit.display_value];
  if (required.some((value) => typeof value !== "string" || !value.trim())) {
    throw new PurchaseCommandError("catalog-snapshot-invalid", 409, "A catalog selection is incomplete.");
  }
  return compact({
    canonical_product_id: product.id,
    canonical_product_version: product.version,
    canonical_product_name: product.name.trim(),
    canonical_product_legacy_code: optionalStored(product.legacy_code),
    canonical_group_id: group.id,
    canonical_group_name: group.name.trim(),
    canonical_group_legacy_code: optionalStored(group.legacy_code),
    canonical_unit_id: unit.unit_id,
    canonical_unit_value: unit.display_value.trim(),
    canonical_unit_raw_value: String(unit.raw_value || unit.display_value).trim(),
  });
}

function optionalStored(value) {
  const clean = String(value || "").trim();
  return clean || undefined;
}

function assertPublicHeader(invoice, expectedId) {
  if (!hasOnlyKeys(invoice, HEADER_KEYS) || invoice.id !== expectedId ||
      invoice.schema_version !== 1 || invoice.workflow_version !== 1 ||
      invoice.workflow_identity !== "purchase_invoice_v1" ||
      !Object.values(STATUS).includes(invoice.status) ||
      !Number.isSafeInteger(invoice.revision) || invoice.revision < 1 ||
      !Number.isSafeInteger(invoice.item_count) || invoice.item_count < 1 || invoice.item_count > 50 ||
      typeof invoice.item_digest !== "string" || !/^[a-f0-9]{64}$/.test(invoice.item_digest) ||
      !SUPPORTED_CURRENCIES.has(invoice.currency) ||
      (invoice.receiving_branch_type !== undefined && invoice.receiving_branch_type !== "branch") ||
      !Array.isArray(invoice.branch_ids) || invoice.branch_ids.length !== 1 ||
      invoice.branch_ids[0] !== invoice.receiving_branch_id ||
      invoice.created_by_role !== "collector" ||
      !Array.isArray(invoice.history) ||
      invoice.history.some((entry) => !hasOnlyKeys(entry, HISTORY_KEYS))) {
    throw new PurchaseCommandError("invoice-malformed", 409, "The purchase invoice is invalid.");
  }
  const serialized = JSON.stringify(invoice).toLowerCase();
  if (/unit_price|invoice_total|accounting_reference|accountant_notes|override_reason/.test(serialized)) {
    throw new PurchaseCommandError("public-price-field-forbidden", 409, "Protected data is public.");
  }
}

function assertPublicItem(invoice, item, expectedId) {
  if (!hasOnlyKeys(item, ITEM_KEYS) || item.id !== expectedId || item.item_id !== expectedId ||
      item.invoice_id !== invoice.id || item.schema_version !== 1 || item.workflow_version !== 1 ||
      item.workflow_identity !== "purchase_invoice_v1" ||
      !Number.isSafeInteger(item.invoice_revision) || item.invoice_revision < 1 ||
      item.invoice_revision > invoice.revision ||
      !Array.isArray(item.branch_ids) || item.branch_ids.length !== 1 ||
      item.branch_ids[0] !== invoice.receiving_branch_id ||
      item.receiving_branch_id !== invoice.receiving_branch_id ||
      item.receiving_brand_id !== invoice.receiving_brand_id ||
      !Number.isSafeInteger(item.line_number) || item.line_number < 1 ||
      (item.source_type !== "catalog" && item.source_type !== "unmatched") ||
      typeof item.original_material_name !== "string" || !item.original_material_name ||
      typeof item.original_group_text !== "string" ||
      typeof item.original_unit_text !== "string" || !item.original_unit_text ||
      typeof item.ordered_quantity !== "number" || !Number.isFinite(item.ordered_quantity) ||
      item.ordered_quantity <= 0 || typeof item.review_status !== "string") {
    throw new PurchaseCommandError("invoice-item-malformed", 409, "A purchase item is invalid.");
  }
  const serialized = JSON.stringify(item).toLowerCase();
  if (/unit_price|line_total|invoice_total|accounting_reference|accountant_notes/.test(serialized)) {
    throw new PurchaseCommandError("public-price-field-forbidden", 409, "Protected data is public.");
  }
  if (item.source_type === "catalog" &&
      (!item.canonical_product_id || !item.canonical_unit_id ||
       item.review_status !== REVIEW_STATUS.notRequired || item.review_task_id !== undefined)) {
    throw new PurchaseCommandError("invoice-item-malformed", 409, "A catalog item is invalid.");
  }
  if (item.source_type === "unmatched" && !item.review_task_id) {
    throw new PurchaseCommandError("invoice-item-malformed", 409, "An unmatched item is invalid.");
  }
}

function requireInvoice(snapshot, invoiceId) {
  if (!snapshot.exists) {
    throw new PurchaseCommandError("invoice-not-found", 404, "The purchase invoice was not found.");
  }
  const invoice = snapshot.data();
  assertPublicHeader(invoice, invoiceId);
  return invoice;
}

function requireState(invoice, status, expectedRevision) {
  if (invoice.status !== status) {
    throw new PurchaseCommandError("invalid-state", 409, "The invoice is not in the required state.");
  }
  if (invoice.revision !== expectedRevision) {
    throw new PurchaseCommandError("stale-revision", 409, "The invoice revision has changed.");
  }
}

function itemsCollection(invoiceRef) {
  return invoiceRef.collection(ITEMS_SUBCOLLECTION);
}

async function readItems(transaction, invoiceRef, invoice) {
  const snapshot = await transaction.get(itemsCollection(invoiceRef).orderBy("line_number", "asc"));
  if (snapshot.size !== invoice.item_count) {
    throw new PurchaseCommandError("items-mismatch", 409, "The item count is inconsistent.");
  }
  const items = snapshot.docs.map((document) => {
    const item = document.data();
    assertPublicItem(invoice, item, document.id);
    return item;
  });
  if (new Set(items.map((item) => item.item_id)).size !== items.length ||
      new Set(items.map((item) => item.line_number)).size !== items.length ||
      purchaseItemDigest(items) !== invoice.item_digest) {
    throw new PurchaseCommandError("item-digest-mismatch", 409, "The item snapshot changed.");
  }
  return items;
}

function requireAmendableState(invoice, expectedRevision) {
  if (!AMENDABLE_STATUSES.has(invoice.status)) {
    throw new PurchaseCommandError(
        "posted-invoice-amendment-blocked",
        409,
        "Completed invoices require a corrective document.",
    );
  }
  if (invoice.revision !== expectedRevision) {
    throw new PurchaseCommandError("stale-revision", 409, "The invoice revision has changed.");
  }
}

// An invoice amendment is tied to one exact public revision. Letting receipt,
// pricing, review, or posting advance that revision while the amendment is
// pending would leave a permanent stale amendment behind. The requester must
// apply or reject it before the normal workflow can continue.
function requireNoPendingAmendment(invoice) {
  if (invoice.open_amendment_id && invoice.open_amendment_status === "pending") {
    throw new PurchaseCommandError(
        "active-amendment-exists", 409, "An amendment must be decided before this workflow step.",
    );
  }
}

function amendmentItemView(item) {
  return compact({
    product_id: item.canonical_product_id,
    product_version: item.canonical_product_version,
    product_name: item.canonical_product_name,
    product_legacy_code: item.canonical_product_legacy_code,
    group_id: item.canonical_group_id,
    group_name: item.canonical_group_name,
    group_legacy_code: item.canonical_group_legacy_code,
    unit_id: item.canonical_unit_id,
    unit_value: item.canonical_unit_value,
    unit_raw_value: item.canonical_unit_raw_value,
    ordered_quantity: item.ordered_quantity,
    line_notes: item.line_notes || "",
  });
}

function amendmentItemDigest(items) {
  const stable = items.map((item) => ({
    operation: item.operation || "update",
    item_id: item.item_id,
    line_number: item.line_number,
    before: item.before,
    after: item.after,
  })).sort((left, right) => left.line_number - right.line_number ||
    left.item_id.localeCompare(right.item_id));
  return canonicalRequestHash(stable);
}

function sameAmendmentItemView(left, right) {
  return canonicalRequestHash(left) === canonicalRequestHash(right);
}

function amendmentItemsCollection(amendmentRef) {
  return amendmentRef.collection(COLLECTIONS.amendmentItems);
}

async function resolveAmendmentItems({
  transaction, firestore, invoice, invoiceItems, amendmentRef, itemChanges,
}) {
  if (!itemChanges) return [];
  if (!AMENDABLE_STATUSES.has(invoice.status)) {
    throw new PurchaseCommandError(
        "item-amendment-stage-blocked",
        409,
        "Materials, units, and quantities can only change before accounting posting.",
    );
  }
  const storedById = new Map(invoiceItems.map((item) => [item.item_id, item]));
  const requested = itemChanges.map((change, index) => {
    if (change.operation === "add") return {change, stored: null, index};
    const stored = storedById.get(change.item_id);
    if (!stored) {
      throw new PurchaseCommandError(
          "item-amendment-invalid",
          409,
          "The purchase item is invalid.",
      );
    }
    if (change.operation === "remove" && stored.source_type !== "catalog") {
      throw new PurchaseCommandError(
          "item-amendment-invalid",
          409,
          "A material awaiting catalog review cannot be removed.",
      );
    }
    const changesCatalogSelection = change.product_id !== undefined || change.unit_id !== undefined;
    if ((stored.source_type !== "catalog" ||
        stored.review_status !== REVIEW_STATUS.notRequired) && changesCatalogSelection) {
      throw new PurchaseCommandError(
          "item-amendment-invalid",
          409,
          "A pending catalog-review line cannot change its catalog selection.",
      );
    }
    return {change, stored, index};
  });
  const catalogRequested = requested.filter(({change, stored}) =>
    change.operation === "add" ||
    (stored?.source_type === "catalog" && stored.review_status === REVIEW_STATUS.notRequired));
  const productIds = [...new Set(catalogRequested.map(({change, stored}) =>
    change.product_id || stored.canonical_product_id))];
  const productSnapshots = await Promise.all(productIds.map((id) => transaction.get(
      firestore.collection(COLLECTIONS.products).doc(id),
  )));
  const products = new Map(productSnapshots.map((snapshot, index) => [
    productIds[index], snapshot.data(),
  ]));
  const groupIds = [...new Set([...products.values()].map((product) =>
    String(product?.group_id || "")))];
  const groupSnapshots = await Promise.all(groupIds.map((id) => transaction.get(
      firestore.collection(COLLECTIONS.groups).doc(id),
  )));
  const groups = new Map(groupSnapshots.map((snapshot, index) => [
    groupIds[index], snapshot.data(),
  ]));

  return requested.map(({change, stored, index}) => {
    if (change.operation === "add") {
      const product = products.get(change.product_id);
      const unit = catalogUnit(product, change.unit_id);
      const canonical = catalogSnapshot(
          product,
          groups.get(String(product?.group_id || "")),
          unit,
          invoice.receiving_brand_id,
      );
      const itemId = deterministicDocumentId(
          "purchase-amendment-added-item", amendmentRef.id, String(index),
      );
      return {
        id: itemId,
        operation: "add",
        amendment_id: amendmentRef.id,
        invoice_id: invoice.id,
        receiving_branch_id: invoice.receiving_branch_id,
        item_id: itemId,
        line_number: invoiceItems.length + index + 1,
        before: null,
        after: amendmentItemView({
          ...canonical,
          ordered_quantity: change.ordered_quantity,
          line_notes: change.line_notes || "",
        }),
      };
    }
    if (change.operation === "remove") {
      return {
        id: stored.item_id,
        operation: "remove",
        amendment_id: amendmentRef.id,
        invoice_id: invoice.id,
        receiving_branch_id: invoice.receiving_branch_id,
        item_id: stored.item_id,
        line_number: stored.line_number,
        before: amendmentItemView(stored),
        after: null,
      };
    }
    if (stored.source_type !== "catalog" || stored.review_status !== REVIEW_STATUS.notRequired) {
      const afterItem = compact({
        ...stored,
        ordered_quantity: change.ordered_quantity ?? stored.ordered_quantity,
        line_notes: Object.prototype.hasOwnProperty.call(change, "line_notes") ?
          change.line_notes : (stored.line_notes || ""),
      });
      const before = amendmentItemView(stored);
      const after = amendmentItemView(afterItem);
      if (sameAmendmentItemView(before, after)) {
        throw new PurchaseCommandError(
            "amendment-no-changes", 400, "An amendment item does not change the invoice.",
        );
      }
      return {
        id: stored.item_id,
        operation: "update",
        amendment_id: amendmentRef.id,
        invoice_id: invoice.id,
        receiving_branch_id: invoice.receiving_branch_id,
        item_id: stored.item_id,
        line_number: stored.line_number,
        before,
        after,
      };
    }
    const productId = change.product_id || stored.canonical_product_id;
    const product = products.get(productId);
    const unitId = change.unit_id || stored.canonical_unit_id;
    const unit = catalogUnit(product, unitId);
    const canonical = catalogSnapshot(
        product,
        groups.get(String(product?.group_id || "")),
        unit,
        invoice.receiving_brand_id,
    );
    const afterItem = compact({
      ...stored,
      original_material_name: canonical.canonical_product_name,
      original_group_text: canonical.canonical_group_name,
      original_unit_text: canonical.canonical_unit_raw_value,
      ...canonical,
      ordered_quantity: change.ordered_quantity ?? stored.ordered_quantity,
      line_notes: Object.prototype.hasOwnProperty.call(change, "line_notes") ?
        change.line_notes : (stored.line_notes || ""),
    });
    const before = amendmentItemView(stored);
    const after = amendmentItemView(afterItem);
    if (sameAmendmentItemView(before, after)) {
      throw new PurchaseCommandError(
          "amendment-no-changes", 400, "An amendment item does not change the invoice.",
      );
    }
    return {
      id: stored.item_id,
      operation: "update",
      amendment_id: amendmentRef.id,
      invoice_id: invoice.id,
      receiving_branch_id: invoice.receiving_branch_id,
      item_id: stored.item_id,
      line_number: stored.line_number,
      before,
      after,
    };
  });
}

function itemWithApprovedAmendment(stored, amendmentItem, nextRevision) {
  if (!sameAmendmentItemView(amendmentItem.before, amendmentItemView(stored))) {
    throw new PurchaseCommandError(
        "stale-revision", 409, "The amendment item no longer matches the invoice.",
    );
  }
  const after = amendmentItem.after;
  if (stored.source_type !== "catalog" ||
      stored.review_status !== REVIEW_STATUS.notRequired) {
    return compact({
      ...stored,
      invoice_revision: nextRevision,
      ordered_quantity: after.ordered_quantity,
      line_notes: after.line_notes || undefined,
    });
  }
  const next = compact({
    ...stored,
    invoice_revision: nextRevision,
    original_material_name: after.product_name,
    original_group_text: after.group_name,
    original_unit_text: after.unit_raw_value,
    canonical_product_id: after.product_id,
    canonical_product_version: after.product_version,
    canonical_product_name: after.product_name,
    canonical_product_legacy_code: after.product_legacy_code,
    canonical_group_id: after.group_id,
    canonical_group_name: after.group_name,
    canonical_group_legacy_code: after.group_legacy_code,
    canonical_unit_id: after.unit_id,
    canonical_unit_value: after.unit_value,
    canonical_unit_raw_value: after.unit_raw_value,
    ordered_quantity: after.ordered_quantity,
    line_notes: after.line_notes || undefined,
  });
  return next;
}

function itemAddedByApprovedAmendment(invoice, amendmentItem, nextRevision) {
  const after = amendmentItem.after;
  return compact({
    id: amendmentItem.item_id,
    invoice_id: invoice.id,
    schema_version: 1,
    workflow_version: 1,
    workflow_identity: "purchase_invoice_v1",
    invoice_revision: nextRevision,
    branch_ids: [invoice.receiving_branch_id],
    receiving_branch_id: invoice.receiving_branch_id,
    receiving_brand_id: invoice.receiving_brand_id,
    line_number: amendmentItem.line_number,
    item_id: amendmentItem.item_id,
    source_type: "catalog",
    original_material_name: after.product_name,
    original_group_text: after.group_name,
    original_unit_text: after.unit_raw_value,
    canonical_product_id: after.product_id,
    canonical_product_version: after.product_version,
    canonical_product_name: after.product_name,
    canonical_product_legacy_code: after.product_legacy_code,
    canonical_group_id: after.group_id,
    canonical_group_name: after.group_name,
    canonical_group_legacy_code: after.group_legacy_code,
    canonical_unit_id: after.unit_id,
    canonical_unit_value: after.unit_value,
    canonical_unit_raw_value: after.unit_raw_value,
    ordered_quantity: after.ordered_quantity,
    line_notes: after.line_notes || undefined,
    review_status: REVIEW_STATUS.notRequired,
  });
}

function assertAmendmentItemDocument(item, amendment, invoice) {
  const keys = new Set([
    "id", "amendment_id", "invoice_id", "receiving_branch_id", "item_id",
    "line_number", "operation", "before", "after",
  ]);
  const viewKeys = new Set([
    "product_id", "product_version", "product_name", "product_legacy_code",
    "group_id", "group_name", "group_legacy_code", "unit_id", "unit_value",
    "unit_raw_value", "ordered_quantity", "line_notes",
  ]);
  const validView = (value) => value && typeof value === "object" &&
    !Array.isArray(value) && Object.keys(value).every((key) => viewKeys.has(key)) &&
    typeof value.product_id === "string" && value.product_id &&
    Number.isSafeInteger(value.product_version) && value.product_version > 0 &&
    typeof value.product_name === "string" && value.product_name &&
    typeof value.group_id === "string" && value.group_id &&
    typeof value.group_name === "string" && value.group_name &&
    typeof value.unit_id === "string" && value.unit_id &&
    typeof value.unit_value === "string" && value.unit_value &&
    typeof value.unit_raw_value === "string" && value.unit_raw_value &&
    typeof value.ordered_quantity === "number" &&
      Number.isFinite(value.ordered_quantity) && value.ordered_quantity > 0 &&
    typeof value.line_notes === "string";
  if (!item || typeof item !== "object" || Array.isArray(item) ||
      !hasOnlyKeys(item, keys) || item.id !== item.item_id ||
      item.amendment_id !== amendment.id || item.invoice_id !== invoice.id ||
      item.receiving_branch_id !== invoice.receiving_branch_id ||
      !Number.isSafeInteger(item.line_number) || item.line_number < 1 ||
      !["update", "remove", "add"].includes(item.operation || "update") ||
      ((item.operation || "update") === "add" ?
        (item.before !== null || !validView(item.after)) :
        (item.operation === "remove" ?
          (!validView(item.before) || item.after !== null) :
          (!validView(item.before) || !validView(item.after) ||
            sameAmendmentItemView(item.before, item.after)))) ||
      /unit_price|line_total|invoice_total|accounting_reference|accountant_notes/.test(
          JSON.stringify(item).toLowerCase(),
      )) {
    throw new PurchaseCommandError(
        "amendment-item-invalid", 409, "The amendment item is invalid.",
    );
  }
}

async function readAmendmentItems(transaction, amendmentRef, amendment, invoice) {
  if (!amendment.has_item_changes) return [];
  const snapshot = await transaction.get(
      amendmentItemsCollection(amendmentRef).orderBy("line_number", "asc"),
  );
  if (snapshot.size !== amendment.item_change_count) {
    throw new PurchaseCommandError(
        "amendment-item-invalid", 409, "The amendment item count is invalid.",
    );
  }
  const items = snapshot.docs.map((document) => document.data());
  items.forEach((item) => assertAmendmentItemDocument(item, amendment, invoice));
  if (new Set(items.map((item) => item.item_id)).size !== items.length ||
      new Set(items.map((item) => item.line_number)).size !== items.length ||
      amendmentItemDigest(items) !== amendment.item_change_digest) {
    throw new PurchaseCommandError(
        "amendment-item-invalid", 409, "The amendment item snapshot is invalid.",
    );
  }
  return items;
}

async function readActor(transaction, firestore, uid, expectedRole) {
  const snapshot = await transaction.get(firestore.collection(COLLECTIONS.users).doc(uid));
  const profile = snapshot.data();
  if (!snapshot.exists || !isOperationalProfile(profile)) {
    throw new PurchaseCommandError("forbidden", 403, "The account cannot perform this operation.");
  }
  const actor = actorFromProfile(uid, profile);
  const expectedRoles = Array.isArray(expectedRole) ? expectedRole : [expectedRole];
  if (!expectedRoles.includes(actor.role)) {
    throw new PurchaseCommandError("forbidden", 403, "The role cannot perform this operation.");
  }
  return actor;
}

async function readOperationalActor(firestore, uid) {
  const snapshot = await firestore.collection(COLLECTIONS.users).doc(uid).get();
  const profile = snapshot.data();
  if (!snapshot.exists || !isOperationalProfile(profile)) {
    throw new PurchaseCommandError("forbidden", 403, "The account cannot read purchase invoices.");
  }
  return actorFromProfile(uid, profile);
}

function mayReadPurchaseInvoice(actor, invoice) {
  if (!invoice || typeof invoice !== "object") return false;
  if (["collector", "accountant", "admin"].includes(actor.role)) return true;
  return actor.role === "manager" && actor.branchId &&
    actor.branchId === String(invoice.receiving_branch_id || "").trim();
}

function publicAmendmentActor(value) {
  if (!value || typeof value !== "object") return null;
  const uid = String(value.uid || "").trim();
  const role = String(value.role || "").trim();
  if (!uid || !["manager", "collector", "accountant"].includes(role)) return null;
  return {uid, name: bounded(value.name, uid, 200), role};
}

function publicAmendmentActors(value) {
  return Array.isArray(value) ? value.map(publicAmendmentActor).filter(Boolean) : [];
}

function publicAmendmentChanges(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const changes = {};
  for (const field of [
    "supplier_name", "supplier_invoice_number", "supplier_invoice_date",
    "general_manager_notes", "currency",
  ]) {
    const change = value[field];
    if (!change || typeof change !== "object" || Array.isArray(change) ||
        typeof change.after !== "string" ||
        (change.before !== null && typeof change.before !== "string")) continue;
    changes[field] = {before: change.before ?? null, after: change.after};
  }
  return changes;
}

function publicIsoTimestamp(value) {
  const candidate = value instanceof Date ? value :
    (value && typeof value.toDate === "function" ? value.toDate() : null);
  return candidate instanceof Date && Number.isFinite(candidate.getTime())
    ? candidate.toISOString()
    : null;
}

// Command responses cross an HTTP boundary, so Firestore Timestamp instances
// must be normalized.  Only callers of publicInvoiceDocument choose the
// whitelisted fields; this helper never serializes an entire stored document.
function publicJsonValue(value) {
  const timestamp = publicIsoTimestamp(value);
  if (timestamp) return timestamp;
  if (Array.isArray(value)) return value.map(publicJsonValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
        Object.entries(value).map(([key, child]) => [key, publicJsonValue(child)]),
    );
  }
  return value;
}

function publicInvoiceDocument(data, fields) {
  const view = {};
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(data, field)) {
      view[field] = publicJsonValue(data[field]);
    }
  }
  return view;
}

async function readPurchaseInvoiceView({firestore, actorUid, invoiceId}) {
  const actor = await readOperationalActor(firestore, actorUid);
  const invoiceRef = firestore.collection(COLLECTIONS.invoices).doc(invoiceId);
  const invoiceSnapshot = await invoiceRef.get();
  const invoice = invoiceSnapshot.data();
  if (!invoiceSnapshot.exists || !mayReadPurchaseInvoice(actor, invoice)) {
    throw new PurchaseCommandError("not-found", 404, "The purchase invoice is unavailable.");
  }
  const itemSnapshot = await itemsCollection(invoiceRef).orderBy("line_number", "asc").get();
  const priceSnapshot = await firestore.collection(COLLECTIONS.prices).doc(invoiceId).get();
  const price = priceSnapshot.data();
  // Expose only sale prices to an authorized invoice viewer. Purchase costs,
  // accounting data and the protected document itself remain private.
  const publicItems = itemSnapshot.docs.map((document) => document.data());
  const lockedSnapshotMatches = price?.locked === true && invoice.status === STATUS.postedToAccounting &&
    Number.isSafeInteger(price.locked_invoice_revision) && price.locked_invoice_revision <= invoice.revision &&
    Array.isArray(price.items) && publicItems.every((item) => {
      const protectedItem = price.items.find((entry) => entry.item_id === item.item_id);
      return protectedItem && protectedItem.original_material_name === item.original_material_name &&
        protectedItem.original_unit_text === item.original_unit_text &&
        protectedItem.ordered_quantity === item.ordered_quantity &&
        protectedItem.received_quantity === item.received_quantity;
    });
  const salePrices = priceSnapshot.exists &&
    ((price?.invoice_revision === invoice.revision && price?.item_digest === invoice.item_digest) || lockedSnapshotMatches) &&
    price?.currency === invoice.currency &&
    Array.isArray(price.sale_prices) ? price.sale_prices.filter((entry) =>
      typeof entry?.item_id === "string" && typeof entry.unit_price === "number" &&
      Number.isFinite(entry.unit_price) && entry.unit_price >= 0,
    ).map((entry) => ({item_id: entry.item_id, unit_price: entry.unit_price})) : [];
  return {
    invoice: publicInvoiceDocument(invoice, HEADER_KEYS),
    items: itemSnapshot.docs.map((document) =>
      publicInvoiceDocument(document.data(), ITEM_KEYS)),
    sale_prices: salePrices,
  };
}

// The amendment is intentionally projected field-by-field. The companion
// amendment-price document remains the only source of financial values.
function publicAmendmentView(data, invoice = {}) {
  return {
    id: String(data.id || ""),
    invoice_id: String(data.invoice_id || ""),
    purchase_number: bounded(invoice.purchase_number, "", 100),
    receiving_branch_id: bounded(invoice.receiving_branch_id, "", 200),
    receiving_branch_name: bounded(invoice.receiving_branch_name, "", 200),
    invoice_revision: Number.isSafeInteger(data.invoice_revision) ? data.invoice_revision : 0,
    status: String(data.status || ""),
    reason: bounded(data.reason, "", 1000),
    changes: publicAmendmentChanges(data.changes),
    has_item_changes: data.has_item_changes === true,
    item_change_count: Number.isSafeInteger(data.item_change_count) ? data.item_change_count : 0,
    includes_protected_price_changes: data.includes_protected_price_changes === true,
    required_approvers: publicAmendmentActors(data.required_approvers),
    approvals: publicAmendmentActors(data.approvals),
    requested_by_name: bounded(data.requested_by_name, "", 200),
    requested_by_role: String(data.requested_by_role || ""),
    requested_at: publicIsoTimestamp(data.requested_at),
    rejection_reason: bounded(data.rejection_reason, "", 1000),
  };
}

async function readPurchaseAmendmentView({firestore, actorUid, invoiceId, amendmentId}) {
  const actor = await readOperationalActor(firestore, actorUid);
  const [invoiceSnapshot, amendmentSnapshot] = await Promise.all([
    firestore.collection(COLLECTIONS.invoices).doc(invoiceId).get(),
    firestore.collection(COLLECTIONS.amendments).doc(amendmentId).get(),
  ]);
  const invoice = invoiceSnapshot.data();
  const amendment = amendmentSnapshot.data();
  if (!invoiceSnapshot.exists || !mayReadPurchaseInvoice(actor, invoice) ||
      !amendmentSnapshot.exists || amendment?.invoice_id !== invoiceId) {
    throw new PurchaseCommandError("not-found", 404, "The amendment is unavailable.");
  }
  const view = publicAmendmentView(amendment, invoice);
  if (amendment.includes_protected_price_changes === true) {
    const priceSnapshot = await firestore.collection(COLLECTIONS.amendmentPrices).doc(amendmentId).get();
    const price = priceSnapshot.data();
    if (priceSnapshot.exists && price?.invoice_id === invoiceId &&
        Array.isArray(price.sale_price_items)) {
      view.sale_price_changes = price.sale_price_items.filter((item) =>
        typeof item?.item_id === "string" &&
        (item.old_unit_price === null || (typeof item.old_unit_price === "number" && Number.isFinite(item.old_unit_price))) &&
        (item.new_unit_price === null || (typeof item.new_unit_price === "number" && Number.isFinite(item.new_unit_price))),
      ).map((item) => ({item_id: item.item_id, before: item.old_unit_price, after: item.new_unit_price}));
    }
  }
  if (view.has_item_changes) {
    const itemSnapshot = await amendmentItemsCollection(
        firestore.collection(COLLECTIONS.amendments).doc(amendmentId),
    ).orderBy("line_number", "asc").get();
    view.item_changes = itemSnapshot.docs.map((document) => publicJsonValue(document.data()));
    for (const change of view.sale_price_changes || []) {
      const item = view.item_changes.find((entry) => entry.item_id === change.item_id);
      if (item?.after?.product_name) change.material_name = String(item.after.product_name).slice(0, 400);
    }
  }
  return view;
}

async function listMyPendingPurchaseAmendments({firestore, actorUid}) {
  const actor = await readOperationalActor(firestore, actorUid);
  const snapshot = await firestore.collection(COLLECTIONS.amendments)
      .where("status", "==", "pending").limit(100).get();
  const candidates = snapshot.docs.map((document) => document.data()).filter((amendment) =>
    Array.isArray(amendment?.required_approvers) &&
    amendment.required_approvers.some((entry) => entry?.uid === actor.uid),
  );
  const results = [];
  for (const amendment of candidates) {
    const approvals = Array.isArray(amendment.approvals) ? amendment.approvals : [];
    if (approvals.some((entry) => entry?.uid === actor.uid)) continue;
    const invoiceId = String(amendment.invoice_id || "").trim();
    if (!invoiceId) continue;
    const invoice = (await firestore.collection(COLLECTIONS.invoices).doc(invoiceId).get()).data();
    if (mayReadPurchaseInvoice(actor, invoice)) {
      results.push(publicAmendmentView(amendment, invoice));
    }
  }
  return results;
}

function commandRef(firestore, command, uid, idempotencyKey) {
  const id = deterministicDocumentId("purchase-invoice-v1", command, uid, idempotencyKey);
  return firestore.collection(COLLECTIONS.commands).doc(id);
}

function replayOf(snapshot, command, uid, requestHash) {
  if (!snapshot.exists) return null;
  const data = snapshot.data();
  if (data.command !== command || data.actor_uid !== uid || data.request_hash !== requestHash) {
    throw new PurchaseCommandError("idempotency-conflict", 409, "The key was used for another request.");
  }
  if (!data.response_data || typeof data.response_data !== "object") {
    throw new PurchaseCommandError("idempotency-record-invalid", 409, "The command receipt is invalid.");
  }
  return {statusCode: data.status_code || 200, responseData: data.response_data, replay: true};
}

async function runIdempotent({
  firestore, command, actorUid, expectedRole, idempotencyKey, requestHash, timestamp, execute,
}) {
  const reference = commandRef(firestore, command, actorUid, idempotencyKey);
  return firestore.runTransaction(async (transaction) => {
    const actor = await readActor(transaction, firestore, actorUid, expectedRole);
    const receipt = await transaction.get(reference);
    const replay = replayOf(receipt, command, actorUid, requestHash);
    if (replay) return replay;
    const result = await execute(transaction, actor);
    transaction.set(reference, {
      id: reference.id,
      command,
      actor_uid: actorUid,
      request_hash: requestHash,
      ...(result.responseData.invoice_id ?
        {invoice_id: result.responseData.invoice_id} : {}),
      status_code: result.statusCode,
      response_data: result.responseData,
      created_at: timestamp,
    });
    return {...result, replay: false};
  });
}

async function activeUsersByRole(transaction, firestore, role) {
  const snapshot = await transaction.get(
      firestore.collection(COLLECTIONS.users).where("role", "==", role),
  );
  return snapshot.docs.filter((doc) => isOperationalProfile(doc.data()) && doc.data().role === role)
      .map((doc) => actorFromProfile(doc.id, doc.data()));
}

async function activeBranchManagers(transaction, firestore, branchId, branch) {
  const assigned = String(branch?.branch_manager_id || "").trim();
  if (assigned) {
    const snapshot = await transaction.get(firestore.collection(COLLECTIONS.users).doc(assigned));
    const data = snapshot.data();
    return snapshot.exists && isOperationalProfile(data) && data.role === "manager" &&
      String(data.branchId || "") === branchId ? [actorFromProfile(assigned, data)] : [];
  }
  const snapshot = await transaction.get(
      firestore.collection(COLLECTIONS.users).where("branchId", "==", branchId),
  );
  return snapshot.docs.filter((doc) => isOperationalProfile(doc.data()) && doc.data().role === "manager")
      .map((doc) => actorFromProfile(doc.id, doc.data()));
}

function assertManager(actor, branchId, branch) {
  if (actor.role !== "manager" || actor.branchId !== branchId) {
    throw new PurchaseCommandError("forbidden", 403, "You cannot act for this branch.");
  }
  const assigned = String(branch.branch_manager_id || "").trim();
  if (assigned && assigned !== actor.uid) {
    throw new PurchaseCommandError("forbidden", 403, "You cannot act for this branch.");
  }
}

function notificationRef(firestore, invoiceId, type, revision, recipientId) {
  return firestore.collection(COLLECTIONS.notifications).doc(deterministicDocumentId(
      "purchase-invoice-v1-notification", invoiceId, type, String(revision), recipientId,
  ));
}

function writeNotifications(transaction, firestore, {
  recipients, invoice, type, title, message, revision, timestamp, excludeUid,
}) {
  const seen = new Set();
  for (const recipient of recipients) {
    const uid = typeof recipient === "string" ? recipient : recipient.uid;
    if (!uid || uid === excludeUid || seen.has(uid)) continue;
    seen.add(uid);
    const reference = notificationRef(firestore, invoice.id, type, revision, uid);
    transaction.set(reference, buildNotificationDocument({
      id: reference.id,
      recipientId: uid,
      title,
      message,
      module: COLLECTIONS.invoices,
      entityCollection: COLLECTIONS.invoices,
      entityId: invoice.id,
      branchId: invoice.receiving_branch_id,
      branchIds: [invoice.receiving_branch_id],
      referenceNumber: invoice.purchase_number,
      notificationType: type,
      timestamp,
      extraData: {purchase_invoice_id: invoice.id},
    }));
  }
}

function writeEvent(transaction, firestore, {invoice, event, revision, suffix = ""}) {
  const id = deterministicDocumentId(
      "purchase-invoice-v1-event", invoice.id, String(revision), event.action, suffix,
  );
  transaction.set(firestore.collection(COLLECTIONS.events).doc(id), {
    id,
    invoice_id: invoice.id,
    workflow_version: 1,
    workflow_identity: "purchase_invoice_v1",
    receiving_branch_id: invoice.receiving_branch_id,
    branch_ids: [invoice.receiving_branch_id],
    revision,
    action: event.action,
    message: event.message,
    actor_id: event.actor_id,
    actor_name: event.actor_name,
    actor_role: event.actor_role,
    created_at: event.timestamp,
  });
}

function responseFor(invoiceId, status, revision, purchaseNumber) {
  return compact({invoice_id: invoiceId, purchase_number: purchaseNumber, status, revision});
}

function nextPurchaseNumber(counterSnapshot, branchCode) {
  const stored = counterSnapshot.exists ? counterSnapshot.data()?.next_number : 0;
  if (!Number.isSafeInteger(stored) || stored < 0 || stored > 999) {
    throw new PurchaseCommandError(
        "purchase-counter-invalid", 409, "The purchase invoice counter is invalid.",
    );
  }
  return {nextNumber: stored, purchaseNumber: `${branchCode}${String(stored).padStart(3, "0")}`};
}

function supplierUniqueKey(payload) {
  if (!payload.supplier_name || !payload.supplier_invoice_number) return null;
  return deterministicDocumentId(
      "purchase-supplier-reference",
      normalizeCatalogText(payload.supplier_name),
      normalizeCatalogText(payload.supplier_invoice_number),
  );
}

async function createPurchaseInvoice({
  firestore, actorUid, payload, idempotencyKey, timestamp, randomUUID,
}) {
  const invoiceRef = firestore.collection(COLLECTIONS.invoices).doc();
  const itemIds = payload.items.map(() => randomUUID());
  const taskIds = payload.items.map((item, index) => item.source_type === "unmatched" ?
    deterministicDocumentId("purchase-product-review", invoiceRef.id, itemIds[index]) : null);
  const requestHash = canonicalRequestHash(payload);
  return runIdempotent({
    firestore,
    command: "create_purchase_invoice",
    actorUid,
    expectedRole: "collector",
    idempotencyKey,
    requestHash,
    timestamp,
    execute: async (transaction, actor) => {
      const branchRef = firestore.collection(COLLECTIONS.branches).doc(payload.receiving_branch_id);
      const branchSnapshot = await transaction.get(branchRef);
      const branch = cleanBranch(branchSnapshot, payload.receiving_branch_id, {requireCode: true});
      const brandSnapshot = await transaction.get(
          firestore.collection(COLLECTIONS.brands).doc(branch.brandId),
      );
      requireBrand(brandSnapshot, branch.brandId);
      const managers = await activeBranchManagers(transaction, firestore, branch.id, branch.data);
      if (managers.length === 0) {
        throw new PurchaseCommandError(
            "receiving-manager-not-configured", 409, "The receiving branch has no active manager.",
        );
      }
      const accountants = payload.items.some((item) => item.source_type === "unmatched") ?
        await activeUsersByRole(transaction, firestore, "accountant") : [];
      if (payload.items.some((item) => item.source_type === "unmatched") && accountants.length === 0) {
        throw new PurchaseCommandError("accountant-not-configured", 409, "No active accountant exists.");
      }

      const catalogInputs = payload.items.map((item, index) => ({item, index}))
          .filter((entry) => entry.item.source_type === "catalog");
      const productSnapshots = await Promise.all(catalogInputs.map((entry) => transaction.get(
          firestore.collection(COLLECTIONS.products).doc(entry.item.product_id),
      )));
      const productEntries = productSnapshots.map((snapshot, index) => {
        const input = catalogInputs[index];
        const product = snapshot.data();
        if (!snapshot.exists || product?.id !== input.item.product_id ||
            product.brand_id !== branch.brandId || product.active !== true) {
          throw new PurchaseCommandError(
              "product-brand-mismatch", 403, "A product does not belong to the receiving brand.",
          );
        }
        return {...input, product, groupId: String(product.group_id || "")};
      });
      const groupIds = [...new Set(productEntries.map((entry) => entry.groupId))];
      const groupSnapshots = await Promise.all(groupIds.map((id) => transaction.get(
          firestore.collection(COLLECTIONS.groups).doc(id),
      )));
      const groups = new Map(groupSnapshots.map((snapshot, index) => [groupIds[index], snapshot.data()]));

      const duplicateKeyId = supplierUniqueKey(payload);
      const duplicateRef = duplicateKeyId ? firestore.collection(COLLECTIONS.supplierKeys).doc(duplicateKeyId) : null;
      const duplicateSnapshot = duplicateRef ? await transaction.get(duplicateRef) : null;
      if (duplicateSnapshot?.exists) {
        throw new PurchaseCommandError(
            "duplicate-supplier-invoice", 409, "A matching supplier invoice already exists.",
        );
      }

      const catalogByIndex = new Map(productEntries.map((entry) => [entry.index, entry]));
      const items = payload.items.map((input, index) => {
        const base = {
          id: itemIds[index],
          invoice_id: invoiceRef.id,
          schema_version: 1,
          workflow_version: 1,
          workflow_identity: "purchase_invoice_v1",
          invoice_revision: 1,
          branch_ids: [branch.id],
          receiving_branch_id: branch.id,
          receiving_brand_id: branch.brandId,
          line_number: index + 1,
          item_id: itemIds[index],
          source_type: input.source_type,
          ordered_quantity: input.ordered_quantity,
          ...(input.line_notes ? {line_notes: input.line_notes} : {}),
        };
        if (input.source_type === "catalog") {
          const entry = catalogByIndex.get(index);
          const unit = catalogUnit(entry.product, input.unit_id);
          const canonical = catalogSnapshot(
              entry.product, groups.get(entry.groupId), unit, branch.brandId,
          );
          return {
            ...base,
            original_material_name: canonical.canonical_product_name,
            original_group_text: canonical.canonical_group_name,
            original_unit_text: canonical.canonical_unit_raw_value,
            ...canonical,
            review_status: REVIEW_STATUS.notRequired,
          };
        }
        return {
          ...base,
          original_material_name: input.material_name,
          original_group_text: input.group_text,
          original_unit_text: input.unit_text,
          review_task_id: taskIds[index],
          review_status: REVIEW_STATUS.pending,
        };
      });
      const itemDigest = purchaseItemDigest(items);
      const counterRef = firestore.collection(COLLECTIONS.counters).doc(branch.id);
      const counterSnapshot = await transaction.get(counterRef);
      const {nextNumber, purchaseNumber} = nextPurchaseNumber(counterSnapshot, branch.branchCode);
      const createdEvent = eventData(
          "purchase_invoice_created",
          "تم إنشاء فاتورة المشتريات وإرسالها إلى الفرع المستلم.",
          actor,
          timestamp,
      );
      const invoice = compact({
        id: invoiceRef.id,
        schema_version: 1,
        workflow_version: 1,
        workflow_identity: "purchase_invoice_v1",
        status: STATUS.pendingReceiverReview,
        revision: 1,
        purchase_number: purchaseNumber,
        receiving_branch_id: branch.id,
        receiving_branch_name: branch.name,
        // Purchase invoices are never addressed to a transfer-only Main
        // Branch. Persist the explicit normal-branch marker required by the
        // public Firestore header schema; older records legitimately lack it.
        receiving_branch_type: "branch",
        receiving_brand_id: branch.brandId,
        branch_ids: [branch.id],
        item_count: items.length,
        item_digest: itemDigest,
        currency: payload.currency,
        supplier_name: payload.supplier_name,
        supplier_invoice_number: payload.supplier_invoice_number,
        supplier_invoice_date: payload.supplier_invoice_date,
        general_manager_notes: payload.general_manager_notes,
        created_by: actor.uid,
        created_by_name: actor.name,
        created_by_role: actor.role,
        created_at: timestamp,
        last_updated: timestamp,
        history: [createdEvent],
      });
      assertPublicHeader(invoice, invoiceRef.id);
      items.forEach((item) => assertPublicItem(invoice, item, item.item_id));

      const provisionalItems = payload.items.map((input, index) =>
        input.provisional_unit_price === undefined ? null : {
          item_id: itemIds[index], unit_price: input.provisional_unit_price,
        }).filter(Boolean);
      const allInitialPricesProvided = provisionalItems.length === items.length;
      transaction.set(invoiceRef, invoice);
      transaction.set(counterRef, {
        id: branch.id,
        scope: "receiving_branch",
        branch_id: branch.id,
        branch_code: branch.branchCode,
        next_number: nextNumber + 1,
        last_purchase_number: purchaseNumber,
        last_invoice_id: invoiceRef.id,
        last_updated: timestamp,
      }, {merge: true});
      items.forEach((item) => transaction.set(itemsCollection(invoiceRef).doc(item.item_id), item));
      transaction.set(firestore.collection(COLLECTIONS.prices).doc(invoiceRef.id), {
        id: invoiceRef.id,
        invoice_id: invoiceRef.id,
        invoice_revision: 1,
        pricing_revision: 0,
        // New invoices collect prices at creation. They become a final
        // invoice-price snapshot after receiving quantities are confirmed.
        pricing_state: allInitialPricesProvided ? "initial" : "provisional",
        pricing_mode: INITIAL_PRICING_MODE,
        item_count: items.length,
        item_digest: itemDigest,
        currency: payload.currency,
        provisional_items: provisionalItems,
        sale_prices: payload.items.map((input, index) => input.sale_unit_price === undefined ? null : {
          item_id: itemIds[index], unit_price: input.sale_unit_price,
        }).filter(Boolean),
        locked: false,
        confirmed_by: actor.uid,
        confirmed_by_name: actor.name,
        confirmed_by_role: actor.role,
        confirmed_at: timestamp,
      });
      payload.items.forEach((input, index) => {
        if (input.source_type !== "unmatched") return;
        const taskId = taskIds[index];
        transaction.set(firestore.collection(COLLECTIONS.reviewTasks).doc(taskId), {
          id: taskId,
          invoice_id: invoiceRef.id,
          invoice_number: purchaseNumber,
          item_id: itemIds[index],
          brand_id: branch.brandId,
          receiving_branch_id: branch.id,
          status: REVIEW_STATUS.pending,
          revision: 1,
          original_material_name: input.material_name,
          original_group_text: input.group_text,
          original_unit_text: input.unit_text,
          suggested_units: input.suggested_units,
          original_snapshot_locked: true,
          created_by: actor.uid,
          created_by_name: actor.name,
          created_at: timestamp,
          updated_at: timestamp,
          history: [{
            action: "review_task_created",
            actor_id: actor.uid,
            actor_name: actor.name,
            actor_role: actor.role,
            created_at: timestamp,
          }],
        });
      });
      if (duplicateRef) {
        transaction.set(duplicateRef, {
          id: duplicateKeyId,
          invoice_id: invoiceRef.id,
          supplier_name_normalized: normalizeCatalogText(payload.supplier_name),
          supplier_invoice_number_normalized: normalizeCatalogText(payload.supplier_invoice_number),
          created_at: timestamp,
        });
      }
      writeEvent(transaction, firestore, {invoice, event: createdEvent, revision: 1});
      writeNotifications(transaction, firestore, {
        recipients: managers,
        invoice,
        type: "purchase_invoice_created",
        title: "فاتورة مشتريات بانتظار الاستلام",
        message: `فاتورة المشتريات ${purchaseNumber} بانتظار مراجعة الكميات.`,
        revision: 1,
        timestamp,
        excludeUid: actor.uid,
      });
      if (accountants.length > 0) {
        writeNotifications(transaction, firestore, {
          recipients: accountants,
          invoice,
          type: "purchase_product_review_required",
          title: "مواد مشتريات تحتاج مراجعة",
          message: `توجد مواد غير مطابقة للكتالوج في الفاتورة ${purchaseNumber}.`,
          revision: 1,
          timestamp,
          excludeUid: actor.uid,
        });
      }
      return {
        statusCode: 201,
        responseData: responseFor(invoiceRef.id, STATUS.pendingReceiverReview, 1, purchaseNumber),
      };
    },
  });
}

function receiptItems(storedItems, receivedItems, revision) {
  if (storedItems.length !== receivedItems.length) {
    throw new PurchaseCommandError("items-mismatch", 409, "Every item must be confirmed once.");
  }
  const byId = new Map(receivedItems.map((item) => [item.item_id, item]));
  return storedItems.map((stored) => {
    const received = byId.get(stored.item_id);
    if (!received) {
      throw new PurchaseCommandError("items-mismatch", 409, "Receipt items do not match.");
    }
    // A receiving count is evidence, not authority to rewrite the purchase
    // quantity. Any variance first requires the audited amendment workflow.
    if (!approximatelyEqual(stored.ordered_quantity, received.received_quantity)) {
      throw new PurchaseCommandError(
          "receipt-quantity-difference-requires-amendment",
          409,
          "A receipt variance requires an approved amendment.",
      );
    }
    const maximumMissing = Math.max(stored.ordered_quantity - received.received_quantity, 0);
    if (received.missing_quantity > maximumMissing) {
      throw new PurchaseCommandError("quantity-inconsistent", 400, "Missing quantity is invalid.");
    }
    return compact({
      ...stored,
      invoice_revision: revision,
      received_quantity: received.received_quantity,
      damaged_quantity: received.damaged_quantity,
      missing_quantity: received.missing_quantity,
      discrepancy_notes: received.discrepancy_notes,
    });
  });
}

async function confirmReceipt({firestore, actorUid, invoiceId, payload, idempotencyKey, timestamp}) {
  const invoiceRef = firestore.collection(COLLECTIONS.invoices).doc(invoiceId);
  const requestHash = canonicalRequestHash({invoice_id: invoiceId, ...payload});
  return runIdempotent({
    firestore,
    command: "confirm_purchase_receipt",
    actorUid,
    expectedRole: "manager",
    idempotencyKey,
    requestHash,
    timestamp,
    execute: async (transaction, actor) => {
      const rawSnapshot = await transaction.get(invoiceRef);
      const raw = rawSnapshot.data();
      const branchId = String(raw?.receiving_branch_id || "");
      if (!rawSnapshot.exists || actor.branchId !== branchId) {
        throw new PurchaseCommandError("forbidden", 403, "You cannot act for this branch.");
      }
      const branchSnapshot = await transaction.get(
          firestore.collection(COLLECTIONS.branches).doc(branchId),
      );
      const branch = cleanBranch(branchSnapshot, branchId);
      assertManager(actor, branchId, branch.data);
      const invoice = requireInvoice(rawSnapshot, invoiceId);
      requireNoPendingAmendment(invoice);
      requireState(invoice, STATUS.pendingReceiverReview, payload.expected_revision);
      const stored = await readItems(transaction, invoiceRef, invoice);
      const priceRef = firestore.collection(COLLECTIONS.prices).doc(invoiceId);
      const priceSnapshot = await transaction.get(priceRef);
      const price = priceSnapshot.data();
      if (!priceSnapshot.exists || price?.locked !== false ||
          price?.invoice_revision !== invoice.revision ||
          price?.item_digest !== invoice.item_digest || price?.currency !== invoice.currency) {
        throw new PurchaseCommandError("price-snapshot-invalid", 409, "The protected price draft is invalid.");
      }

      // New invoices always proceed from the receiving manager to accounting.
      // Historical documents omit pricing_mode and continue below unchanged.
      if (price.pricing_mode === INITIAL_PRICING_MODE) {
        const accountants = await activeUsersByRole(transaction, firestore, "accountant");
        if (accountants.length === 0) {
          throw new PurchaseCommandError("accountant-not-configured", 409, "No active accountant exists.");
        }
        const revision = invoice.revision + 1;
        const items = receiptItems(stored, payload.items, revision);
        const digest = purchaseItemDigest(items);
        const provisionalByItemId = new Map(
            (Array.isArray(price.provisional_items) ? price.provisional_items : [])
                .filter((entry) => entry && typeof entry.item_id === "string" &&
                    typeof entry.unit_price === "number")
                .map((entry) => [entry.item_id, entry.unit_price]),
        );
        const completeInitialPrice = price.pricing_state === "initial" &&
            provisionalByItemId.size === items.length &&
            items.every((item) => provisionalByItemId.has(item.item_id));
        let nextPrice = {...price, invoice_revision: revision, item_digest: digest};
        let eventAction = "purchase_receipt_sent_to_accounting";
        let eventMessage = "Purchase receipt was confirmed and sent directly to accounting.";
        let priceMemory;
        if (completeInitialPrice) {
          const finalItems = finalPriceItems(items, items.map((item) => ({
            item_id: item.item_id,
            unit_price: provisionalByItemId.get(item.item_id),
          })));
          const memory = priceMemoryEntries(firestore, invoiceId, finalItems, invoice.currency);
          const latestSnapshots = await Promise.all(memory.map((entry) => transaction.get(entry.latestRef)));
          latestSnapshots.forEach((snapshot, index) => validateLatest(snapshot, memory[index], invoice.currency));
          const historySnapshots = await Promise.all(memory.map((entry) => transaction.get(entry.historyRef)));
          if (historySnapshots.some((snapshot) => snapshot.exists)) {
            throw new PurchaseCommandError("price-history-conflict", 409, "A price history event exists.");
          }
          const total = finalItems.reduce((sum, item) => sum + item.line_total, 0);
          if (!Number.isFinite(total)) {
            throw new PurchaseCommandError("invalid-argument", 400, "The invoice total is invalid.");
          }
          const initialPricer = {
            uid: String(price.confirmed_by || invoice.created_by),
            name: String(price.confirmed_by_name || invoice.created_by_name),
            role: String(price.confirmed_by_role || invoice.created_by_role),
          };
          if (initialPricer.role !== "collector") {
            throw new PurchaseCommandError("price-snapshot-invalid", 409, "The initial price author is invalid.");
          }
          nextPrice = compact({
            ...nextPrice,
            pricing_revision: 1,
            pricing_state: "confirmed",
            item_count: invoice.item_count,
            provisional_items: Array.isArray(price.provisional_items) ? price.provisional_items : [],
            items: finalItems,
            invoice_total: total,
            confirmed_by: initialPricer.uid,
            confirmed_by_name: initialPricer.name,
            confirmed_by_role: initialPricer.role,
            confirmed_at: timestamp,
            locked: false,
          });
          // Keep the write plan until every transaction read, including the
          // task-close query below, is complete. Firestore rejects reads once
          // a transaction has started writing.
          priceMemory = {memory, latestSnapshots, initialPricer};
          eventAction = "purchase_initial_prices_confirmed";
          eventMessage = "Initial purchase prices were confirmed using received quantities.";
        }
        if (!hasOnlyKeys(nextPrice, PROTECTED_PRICE_KEYS)) {
          throw new PurchaseCommandError("internal", 500, "The protected price schema is invalid.");
        }
        // This query both reads and resolves the manager's inbox task. It must
        // run after the protected-price reads and before any price-memory write.
        await closeOpenTasks(transaction, firestore, {
          entityId: invoiceId,
          recipientIds: [actor.uid],
          notificationTypes: ["purchase_invoice_created"],
          timestamp,
        });
        if (priceMemory) {
          writePriceMemory(
              transaction, priceMemory.memory, priceMemory.latestSnapshots,
              invoice.currency, invoiceId, invoice.purchase_number,
              priceMemory.initialPricer, timestamp,
          );
        }
        const event = eventData(eventAction, eventMessage, actor, timestamp);
        transaction.update(invoiceRef, compact({
          status: STATUS.pendingAccountingEntry,
          revision,
          item_digest: digest,
          receiver_notes: payload.receiver_notes,
          receipt_confirmed_by: actor.uid,
          receipt_confirmed_by_name: actor.name,
          receipt_confirmed_at: timestamp,
          last_updated: timestamp,
          history: historyWithEvent(invoice, event),
        }));
        items.forEach((item) => transaction.set(itemsCollection(invoiceRef).doc(item.item_id), item));
        transaction.set(priceRef, nextPrice);
        writeEvent(transaction, firestore, {invoice, event, revision});
        writeNotifications(transaction, firestore, {
          recipients: accountants,
          invoice,
          type: "purchase_receipt_sent_to_accounting",
          title: "Purchase invoice awaiting accounting",
          message: `Purchase invoice ${invoice.purchase_number} was received.`,
          revision,
          timestamp,
          excludeUid: actor.uid,
        });
        return {
          statusCode: 200,
          responseData: responseFor(invoiceId, STATUS.pendingAccountingEntry, revision),
        };
      }
      const collectors = await activeUsersByRole(transaction, firestore, "collector");
      if (collectors.length === 0) {
        throw new PurchaseCommandError("general-manager-not-configured", 409, "No general manager exists.");
      }
      const revision = invoice.revision + 1;
      const items = receiptItems(stored, payload.items, revision);
      const digest = purchaseItemDigest(items);
      const event = eventData(
          "purchase_receipt_confirmed",
          "أكد مدير الفرع المستلم الكميات المستلمة.",
          actor,
          timestamp,
      );
      await closeOpenTasks(transaction, firestore, {
        entityId: invoiceId,
        recipientIds: [actor.uid],
        notificationTypes: ["purchase_invoice_created"],
        timestamp,
      });
      transaction.update(invoiceRef, compact({
        status: STATUS.pendingPriceEntry,
        revision,
        item_digest: digest,
        receiver_notes: payload.receiver_notes,
        receipt_confirmed_by: actor.uid,
        receipt_confirmed_by_name: actor.name,
        receipt_confirmed_at: timestamp,
        last_updated: timestamp,
        history: historyWithEvent(invoice, event),
      }));
      items.forEach((item) => transaction.set(itemsCollection(invoiceRef).doc(item.item_id), item));
      transaction.update(firestore.collection(COLLECTIONS.prices).doc(invoiceId), {
        invoice_revision: revision,
        item_digest: digest,
      });
      writeEvent(transaction, firestore, {invoice, event, revision});
      writeNotifications(transaction, firestore, {
        recipients: collectors,
        invoice,
        type: "purchase_receipt_confirmed",
        title: "فاتورة مشتريات بانتظار التسعير",
        message: `تم استلام فاتورة المشتريات ${invoice.purchase_number}.`,
        revision,
        timestamp,
        excludeUid: actor.uid,
      });
      return {
        statusCode: 200,
        responseData: responseFor(invoiceId, STATUS.pendingPriceEntry, revision),
      };
    },
  });
}

function finalPriceItems(storedItems, inputs) {
  if (storedItems.length !== inputs.length) {
    throw new PurchaseCommandError("items-mismatch", 409, "Every item must be priced once.");
  }
  const byId = new Map(inputs.map((item) => [item.item_id, item.unit_price]));
  return storedItems.map((item) => {
    if (!byId.has(item.item_id) || !Number.isFinite(item.received_quantity)) {
      throw new PurchaseCommandError("items-mismatch", 409, "Pricing items do not match.");
    }
    const price = byId.get(item.item_id);
    const total = price * item.received_quantity;
    if (!Number.isFinite(total)) {
      throw new PurchaseCommandError("invalid-argument", 400, "A line total is invalid.");
    }
    return compact({
      item_id: item.item_id,
      source_type: item.source_type,
      original_material_name: item.original_material_name,
      original_unit_text: item.original_unit_text,
      canonical_product_id: item.canonical_product_id,
      canonical_product_version: item.canonical_product_version,
      canonical_unit_id: item.canonical_unit_id,
      canonical_unit_value: item.canonical_unit_value,
      receiving_brand_id: item.receiving_brand_id,
      ordered_quantity: item.ordered_quantity,
      received_quantity: item.received_quantity,
      unit_price: price,
      line_total: total,
    });
  });
}

function validateLatest(snapshot, entry, currency) {
  if (!snapshot.exists) return;
  const data = snapshot.data();
  if (data.id !== entry.latestKey || data.latest_key !== entry.latestKey ||
      data.brand_id !== entry.item.receiving_brand_id ||
      data.product_id !== entry.item.canonical_product_id ||
      data.unit_id !== entry.item.canonical_unit_id || data.currency !== currency ||
      typeof data.price !== "number" || !Number.isFinite(data.price) || data.price < 0 ||
      !Number.isSafeInteger(data.version) || data.version < 1) {
    throw new PurchaseCommandError("price-memory-conflict", 409, "Price memory is inconsistent.");
  }
}

function priceMemoryEntries(firestore, invoiceId, items, currency) {
  return items.filter((item) => item.canonical_product_id && item.canonical_unit_id)
      .map((item) => {
        const latestKey = productPriceLatestKey({
          brandId: item.receiving_brand_id,
          productId: item.canonical_product_id,
          unitId: item.canonical_unit_id,
          currency,
        });
        const historyId = deterministicDocumentId(
            "purchase-invoice-v1-price-history", invoiceId, item.item_id,
        );
        return {
          item,
          latestKey,
          latestRef: firestore.collection(COLLECTIONS.priceLatest).doc(latestKey),
          historyRef: firestore.collection(COLLECTIONS.priceHistory).doc(historyId),
        };
      });
}

function writePriceMemory(transaction, entries, latestSnapshots, currency, invoiceId, purchaseNumber, actor, timestamp) {
  entries.forEach((entry, index) => {
    const previous = latestSnapshots[index].data();
    const version = (Number.isSafeInteger(previous?.version) ? previous.version : 0) + 1;
    const common = {
      brand_id: entry.item.receiving_brand_id,
      product_id: entry.item.canonical_product_id,
      unit_id: entry.item.canonical_unit_id,
      unit_value: entry.item.canonical_unit_value,
      currency,
      price: entry.item.unit_price,
      source_type: PRICE_SOURCE.purchaseInvoice,
      source_invoice_id: invoiceId,
      source_invoice_number: purchaseNumber,
      changed_by: actor.uid,
      changed_by_name: actor.name,
      changed_by_role: actor.role,
      changed_at: timestamp,
      version,
    };
    transaction.set(entry.latestRef, {
      id: entry.latestKey,
      latest_key: entry.latestKey,
      history_event_id: entry.historyRef.id,
      ...common,
    });
    transaction.set(entry.historyRef, compact({
      id: entry.historyRef.id,
      latest_key: entry.latestKey,
      ...common,
      previous_price: typeof previous?.price === "number" ? previous.price : undefined,
      previous_source_invoice_id: optionalStored(previous?.source_invoice_id),
    }));
  });
}

function priceSelectionFromProduct(snapshot, productId, unitId) {
  if (!snapshot.exists || !activeDocument(snapshot.data())) {
    throw new PurchaseCommandError("product-not-found", 404, "The catalog product is unavailable.");
  }
  const product = snapshot.data();
  const brandId = String(product.brand_id || "").trim();
  const unit = catalogUnit(product, unitId);
  if (!brandId || !unit || unit.active === false ||
      typeof unit.display_value !== "string" || !unit.display_value.trim() ||
      typeof unit.raw_value !== "string" || !unit.raw_value.trim()) {
    throw new PurchaseCommandError("catalog-snapshot-invalid", 409, "A catalog price selection is invalid.");
  }
  return {
    brandId,
    productId,
    unitId,
    unitValue: unit.display_value.trim(),
  };
}

function validateStoredPriceMemory(snapshot, latestKey, selection, currency) {
  if (!snapshot.exists) return null;
  const data = snapshot.data();
  if (data.id !== latestKey || data.latest_key !== latestKey ||
      data.brand_id !== selection.brandId || data.product_id !== selection.productId ||
      data.unit_id !== selection.unitId || data.unit_value !== selection.unitValue ||
      data.currency !== currency || typeof data.price !== "number" ||
      !Number.isFinite(data.price) || data.price < 0 ||
      !Number.isSafeInteger(data.version) || data.version < 1 ||
      (data.source_type !== undefined &&
        data.source_type !== PRICE_SOURCE.purchaseInvoice &&
        data.source_type !== PRICE_SOURCE.catalogManual)) {
    throw new PurchaseCommandError("price-memory-conflict", 409, "Price memory is inconsistent.");
  }
  return data;
}

async function updateCatalogPrice({
  firestore, actorUid, payload, idempotencyKey, timestamp,
}) {
  const requestHash = canonicalRequestHash(payload);
  return runIdempotent({
    firestore,
    command: "upsert_catalog_price",
    actorUid,
    expectedRole: ["collector", "accountant"],
    idempotencyKey,
    requestHash,
    timestamp,
    execute: async (transaction, actor) => {
      const productRef = firestore.collection(COLLECTIONS.products).doc(payload.product_id);
      const productSnapshot = await transaction.get(productRef);
      const selection = priceSelectionFromProduct(
          productSnapshot, payload.product_id, payload.unit_id,
      );
      const latestKey = productPriceLatestKey({
        brandId: selection.brandId,
        productId: selection.productId,
        unitId: selection.unitId,
        currency: payload.currency,
      });
      const latestRef = firestore.collection(COLLECTIONS.priceLatest).doc(latestKey);
      const historyRef = firestore.collection(COLLECTIONS.priceHistory).doc(
          deterministicDocumentId(
              "catalog-manual-price-v1", latestKey, actor.uid, idempotencyKey,
          ),
      );
      const [latestSnapshot, historySnapshot] = await Promise.all([
        transaction.get(latestRef), transaction.get(historyRef),
      ]);
      if (historySnapshot.exists) {
        throw new PurchaseCommandError("price-history-conflict", 409, "A price history event exists.");
      }
      const previous = validateStoredPriceMemory(
          latestSnapshot, latestKey, selection, payload.currency,
      );
      const version = (previous?.version || 0) + 1;
      const common = {
        brand_id: selection.brandId,
        product_id: selection.productId,
        unit_id: selection.unitId,
        unit_value: selection.unitValue,
        currency: payload.currency,
        price: payload.price,
        source_type: PRICE_SOURCE.catalogManual,
        source_invoice_id: "",
        changed_by: actor.uid,
        changed_by_name: actor.name,
        changed_by_role: actor.role,
        changed_at: timestamp,
        version,
      };
      transaction.set(latestRef, {
        id: latestKey,
        latest_key: latestKey,
        history_event_id: historyRef.id,
        ...common,
      });
      transaction.set(historyRef, compact({
        id: historyRef.id,
        latest_key: latestKey,
        ...common,
        previous_price: typeof previous?.price === "number" ? previous.price : undefined,
        previous_source_invoice_id: optionalStored(previous?.source_invoice_id),
      }));
      return {
        statusCode: 200,
        responseData: {
          product_id: selection.productId,
          unit_id: selection.unitId,
          currency: payload.currency,
          version,
        },
      };
    },
  });
}

async function confirmPrices({firestore, actorUid, invoiceId, payload, idempotencyKey, timestamp}) {
  const invoiceRef = firestore.collection(COLLECTIONS.invoices).doc(invoiceId);
  const priceRef = firestore.collection(COLLECTIONS.prices).doc(invoiceId);
  const requestHash = canonicalRequestHash({invoice_id: invoiceId, ...payload});
  return runIdempotent({
    firestore,
    command: "confirm_purchase_prices",
    actorUid,
    expectedRole: ["collector", "accountant"],
    idempotencyKey,
    requestHash,
    timestamp,
    execute: async (transaction, actor) => {
      const [invoiceSnapshot, priceSnapshot] = await Promise.all([
        transaction.get(invoiceRef), transaction.get(priceRef),
      ]);
      const invoice = requireInvoice(invoiceSnapshot, invoiceId);
      requireNoPendingAmendment(invoice);
      const storedItems = await readItems(transaction, invoiceRef, invoice);
      const currentPrice = priceSnapshot.data();
      const legacyPricing = invoice.status === STATUS.pendingPriceEntry &&
          actor.role === "collector" && currentPrice?.pricing_mode !== INITIAL_PRICING_MODE;
      const accountantPricing = invoice.status === STATUS.pendingAccountingEntry &&
          actor.role === "accountant" && currentPrice?.pricing_mode === INITIAL_PRICING_MODE;
      if (!legacyPricing && !accountantPricing) {
        throw new PurchaseCommandError("invalid-state", 409, "Price confirmation is unavailable in the current workflow state.");
      }
      if (invoice.revision !== payload.expected_revision) {
        throw new PurchaseCommandError("stale-revision", 409, "The invoice revision has changed.");
      }
      if (!priceSnapshot.exists || currentPrice?.locked !== false ||
          currentPrice?.pricing_state !== "provisional" ||
          currentPrice?.item_digest !== invoice.item_digest ||
          currentPrice?.invoice_revision !== invoice.revision ||
          currentPrice?.currency !== invoice.currency) {
        throw new PurchaseCommandError("price-snapshot-invalid", 409, "The protected price draft is invalid.");
      }
      const items = finalPriceItems(storedItems, payload.items);
      const memory = priceMemoryEntries(firestore, invoiceId, items, invoice.currency);
      const latestSnapshots = await Promise.all(memory.map((entry) => transaction.get(entry.latestRef)));
      latestSnapshots.forEach((snapshot, index) => validateLatest(snapshot, memory[index], invoice.currency));
      const historySnapshots = await Promise.all(memory.map((entry) => transaction.get(entry.historyRef)));
      if (historySnapshots.some((snapshot) => snapshot.exists)) {
        throw new PurchaseCommandError("price-history-conflict", 409, "A price history event exists.");
      }
      const accountants = await activeUsersByRole(transaction, firestore, "accountant");
      if (legacyPricing && accountants.length === 0) {
        throw new PurchaseCommandError("accountant-not-configured", 409, "No active accountant exists.");
      }
      const revision = invoice.revision + 1;
      const total = items.reduce((sum, item) => sum + item.line_total, 0);
      if (!Number.isFinite(total)) {
        throw new PurchaseCommandError("invalid-argument", 400, "The invoice total is invalid.");
      }
      const protectedDocument = compact({
        id: invoiceId,
        invoice_id: invoiceId,
        invoice_revision: revision,
        pricing_revision: 1,
        pricing_state: "confirmed",
        item_count: invoice.item_count,
        item_digest: invoice.item_digest,
        currency: invoice.currency,
        pricing_mode: currentPrice.pricing_mode,
        provisional_items: Array.isArray(currentPrice.provisional_items) ?
          currentPrice.provisional_items : [],
        sale_prices: Array.isArray(currentPrice.sale_prices) ? currentPrice.sale_prices : [],
        items,
        invoice_total: total,
        pricing_notes: payload.pricing_notes,
        confirmed_by: actor.uid,
        confirmed_by_name: actor.name,
        confirmed_by_role: actor.role,
        confirmed_at: timestamp,
        locked: false,
      });
      if (!hasOnlyKeys(protectedDocument, PROTECTED_PRICE_KEYS)) {
        throw new PurchaseCommandError("internal", 500, "The protected price schema is invalid.");
      }
      await closeOpenTasks(transaction, firestore, {
        entityId: invoiceId,
        recipientIds: [actor.uid],
        notificationTypes: ["purchase_receipt_confirmed"],
        timestamp,
      });
      transaction.set(priceRef, protectedDocument);
      writePriceMemory(
          transaction, memory, latestSnapshots, invoice.currency, invoiceId,
          invoice.purchase_number, actor, timestamp,
      );
      const event = eventData(
          "purchase_prices_confirmed",
          "أكد المدير العام أسعار فاتورة المشتريات.",
          actor,
          timestamp,
      );
      transaction.update(invoiceRef, {
        status: STATUS.pendingAccountingEntry,
        revision,
        last_updated: timestamp,
        history: historyWithEvent(invoice, event),
      });
      writeEvent(transaction, firestore, {invoice, event, revision});
      writeNotifications(transaction, firestore, {
        recipients: accountants,
        invoice,
        type: "purchase_prices_confirmed",
        title: "فاتورة مشتريات جاهزة للمحاسبة",
        message: `فاتورة المشتريات ${invoice.purchase_number} جاهزة للترحيل.`,
        revision,
        timestamp,
        excludeUid: actor.uid,
      });
      return {
        statusCode: 200,
        responseData: responseFor(invoiceId, STATUS.pendingAccountingEntry, revision),
      };
    },
  });
}

function taskHistory(task, action, actor, timestamp, note, extra = {}) {
  const history = Array.isArray(task.history) ? task.history : [];
  return [...history, compact({
    action,
    actor_id: actor.uid,
    actor_name: actor.name,
    actor_role: actor.role,
    created_at: timestamp,
    note,
    ...extra,
  })];
}

function assertReviewTask(task, taskId, invoice, item, expectedRevision) {
  if (!task || task.id !== taskId || task.invoice_id !== invoice.id ||
      task.item_id !== item.item_id || task.brand_id !== invoice.receiving_brand_id ||
      task.receiving_branch_id !== invoice.receiving_branch_id ||
      task.original_snapshot_locked !== true ||
      task.original_material_name !== item.original_material_name ||
      task.original_group_text !== item.original_group_text ||
      task.original_unit_text !== item.original_unit_text ||
      !Number.isSafeInteger(task.revision) || task.revision !== expectedRevision) {
    throw new PurchaseCommandError("review-task-invalid", 409, "The review task is invalid.");
  }
}

function productAuditSnapshot(data) {
  const fields = [
    "id", "brand_id", "group_id", "name", "normalized_name", "legacy_code", "units",
    "primary_unit_id", "active", "version", "name_unique_key_id",
    "legacy_code_unique_key_id", "last_audit_event_id",
  ];
  return Object.fromEntries(fields.filter((field) => data[field] !== undefined)
      .map((field) => [field, data[field]]));
}

function groupAuditSnapshot(data) {
  const fields = [
    "id", "brand_id", "name", "normalized_name", "active", "last_audit_event_id",
    "is_system_group", "system_key",
  ];
  return Object.fromEntries(fields.filter((field) => data[field] !== undefined)
      .map((field) => [field, data[field]]));
}

function auditData({id, entityType, entityId, brandId, action, actor, timestamp, before, after, reason}) {
  return compact({
    id,
    entity_type: entityType,
    entity_id: entityId,
    brand_id: brandId,
    action,
    before,
    after,
    reason,
    actor_uid: actor.uid,
    actor_name: actor.name,
    actor_role: actor.role,
    created_at: timestamp,
  });
}

function uniqueKeyData({id, brandId, keyType, normalizedValue, productId, actor, timestamp}) {
  return {
    id,
    brand_id: brandId,
    key_type: keyType,
    normalized_value: normalizedValue,
    product_id: productId,
    active: true,
    created_by: actor.uid,
    created_at: timestamp,
    updated_by: actor.uid,
    updated_at: timestamp,
  };
}

// Product units are deliberately validated in trusted server code. Firestore
// Rules cannot safely iterate an arbitrary list of maps without exceeding the
// Rules expression limit, while the product document supports up to 50 units.
const CATALOG_UNIT_KEYS = new Set([
  "unit_id", "display_value", "raw_value", "base_unit_factor", "normalized_value",
]);
const CATALOG_SOURCE_METADATA_KEYS = new Set([
  "source_profile", "source_file_sha256", "source_sheet", "source_row",
  "raw_material_value", "raw_group_value", "raw_primary_unit", "raw_unit_2",
  "raw_unit_3", "source_fingerprint", "import_id", "original_group_missing",
  "fallback_system_group_assigned", "fallback_system_group_key",
  "fallback_system_group_id",
]);

function catalogPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype;
}

function catalogString(value, field, maximum = 400) {
  const clean = typeof value === "string" ? value.trim() : "";
  if (!clean || Buffer.byteLength(clean, "utf8") > maximum || /[\u0000-\u001f\u007f]/.test(clean)) {
    throw new PurchaseCommandError("invalid-catalog-product", 400, `${field} is invalid.`);
  }
  return clean;
}

function optionalCatalogString(value, field, maximum = 400) {
  if (value === undefined || value === null || value === "") return undefined;
  return catalogString(value, field, maximum);
}

function assertNoProtectedCatalogData(value) {
  if (Array.isArray(value)) {
    value.forEach(assertNoProtectedCatalogData);
    return;
  }
  if (!catalogPlainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    const normalizedKey = String(key).toLowerCase();
    if (normalizedKey.includes("price") || normalizedKey.includes("cost") || normalizedKey.includes("سعر")) {
      throw new PurchaseCommandError(
          "protected-price-field-forbidden", 400,
          "Protected price data cannot be stored in the catalog.",
      );
    }
    assertNoProtectedCatalogData(child);
  }
}

function validateCatalogUnits(value, primaryUnitId) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 50) {
    throw new PurchaseCommandError("invalid-catalog-product", 400, "Catalog units are invalid.");
  }
  const ids = new Set();
  const units = value.map((entry, index) => {
    if (!catalogPlainObject(entry) || Object.keys(entry).some((key) => !CATALOG_UNIT_KEYS.has(key))) {
      throw new PurchaseCommandError("invalid-catalog-product", 400, "Catalog unit fields are invalid.");
    }
    const unitId = catalogString(entry.unit_id, `units[${index}].unit_id`, 128);
    const displayValue = catalogString(entry.display_value, `units[${index}].display_value`, 300);
    const rawValue = catalogString(entry.raw_value, `units[${index}].raw_value`, 300);
    // Older review tasks stored units before conversion factors were added;
    // their implicit factor is one and remains compatible.
    const factor = entry.base_unit_factor === undefined ? 1 : entry.base_unit_factor;
    if (typeof factor !== "number" || !Number.isFinite(factor) || factor <= 0) {
      throw new PurchaseCommandError("invalid-catalog-product", 400, "Catalog unit conversion is invalid.");
    }
    if (ids.has(unitId)) {
      throw new PurchaseCommandError("invalid-catalog-product", 400, "Catalog unit IDs must be unique.");
    }
    ids.add(unitId);
    const normalizedValue = optionalCatalogString(entry.normalized_value, `units[${index}].normalized_value`, 300);
    return compact({
      unit_id: unitId,
      display_value: displayValue,
      raw_value: rawValue,
      base_unit_factor: factor,
      normalized_value: normalizedValue,
    });
  });
  const cleanPrimaryUnitId = catalogString(primaryUnitId, "primary_unit_id", 128);
  if (!ids.has(cleanPrimaryUnitId)) {
    throw new PurchaseCommandError("invalid-catalog-product", 400, "The primary catalog unit is missing.");
  }
  if (units.find((unit) => unit.unit_id === cleanPrimaryUnitId).base_unit_factor !== 1) {
    throw new PurchaseCommandError("invalid-catalog-product", 400, "The primary unit factor must equal one.");
  }
  assertNoProtectedCatalogData(units);
  return {units, primaryUnitId: cleanPrimaryUnitId};
}

function validateCatalogSourceMetadata(value) {
  if (value === undefined || value === null) return undefined;
  if (!catalogPlainObject(value) || Object.keys(value).some((key) => !CATALOG_SOURCE_METADATA_KEYS.has(key))) {
    throw new PurchaseCommandError("invalid-catalog-product", 400, "Catalog source metadata is invalid.");
  }
  assertNoProtectedCatalogData(value);
  for (const [key, entry] of Object.entries(value)) {
    if (["original_group_missing", "fallback_system_group_assigned"].includes(key)) {
      if (typeof entry !== "boolean") {
        throw new PurchaseCommandError("invalid-catalog-product", 400, "Catalog source metadata is invalid.");
      }
    } else if (key === "source_row") {
      if (!Number.isInteger(entry) || entry < 0) {
        throw new PurchaseCommandError("invalid-catalog-product", 400, "Catalog source metadata is invalid.");
      }
    } else if (typeof entry !== "string") {
      throw new PurchaseCommandError("invalid-catalog-product", 400, "Catalog source metadata is invalid.");
    }
  }
  return value;
}

function validateCatalogProductPayload(payload, {mode}) {
  if (!catalogPlainObject(payload)) {
    throw new PurchaseCommandError("invalid-argument", 400, "The catalog product payload is invalid.");
  }
  const keys = mode === "create" ?
    new Set(["brand_id", "group_id", "name", "legacy_code", "units", "primary_unit_id", "source_metadata"]) :
    new Set(["group_id", "name", "legacy_code", "units", "primary_unit_id", "source_metadata"]);
  if (Object.keys(payload).some((key) => !keys.has(key))) {
    throw new PurchaseCommandError("invalid-argument", 400, "The catalog product payload has unknown fields.");
  }
  const normalizedUnits = validateCatalogUnits(payload.units, payload.primary_unit_id);
  return compact({
    brand_id: mode === "create" ? catalogString(payload.brand_id, "brand_id", 128) : undefined,
    group_id: catalogString(payload.group_id, "group_id", 128),
    name: catalogString(payload.name, "name", 400),
    legacy_code: optionalCatalogString(payload.legacy_code, "legacy_code", 200),
    units: normalizedUnits.units,
    primary_unit_id: normalizedUnits.primaryUnitId,
    source_metadata: validateCatalogSourceMetadata(payload.source_metadata),
  });
}

function validateCatalogLifecyclePayload(payload) {
  if (!catalogPlainObject(payload) || Object.keys(payload).some((key) => key !== "reason")) {
    throw new PurchaseCommandError("invalid-argument", 400, "The catalog product payload is invalid.");
  }
  return {reason: catalogString(payload.reason, "reason", 1000)};
}

function catalogProductSnapshot(data) {
  return productAuditSnapshot(data);
}

function assertCatalogGroup(group, brandId) {
  if (!group?.exists || group.data()?.brand_id !== brandId || group.data()?.active !== true) {
    throw new PurchaseCommandError("catalog-group-invalid", 409, "The selected product group is invalid.");
  }
}

function assertCatalogBrand(brand, brandId) {
  if (!brand?.exists || !activeDocument(brand.data()) ||
      (brand.data()?.id !== undefined && brand.data()?.id !== brandId)) {
    throw new PurchaseCommandError("catalog-brand-invalid", 409, "The selected brand is invalid.");
  }
}

function assertCatalogKeyAvailable(snapshot, productId) {
  if (snapshot.exists && String(snapshot.data()?.product_id || "") !== productId) {
    throw new PurchaseCommandError("catalog-duplicate", 409, "A normalized duplicate product exists.");
  }
}

function sameCanonicalJson(left, right) {
  // Firestore and client SDKs may return the same map in a different key order.
  return isDeepStrictEqual(left || {}, right || {});
}

async function createCatalogProduct({firestore, actorUid, payload, idempotencyKey, timestamp, randomUUID}) {
  const productRef = firestore.collection(COLLECTIONS.products).doc();
  const requestHash = canonicalRequestHash(payload);
  return runIdempotent({
    firestore, command: "create_catalog_product", actorUid,
    expectedRole: ["collector", "accountant"], idempotencyKey, requestHash, timestamp,
    execute: async (transaction, actor) => {
      const brandRef = firestore.collection(COLLECTIONS.brands).doc(payload.brand_id);
      const groupRef = firestore.collection(COLLECTIONS.groups).doc(payload.group_id);
      const normalizedName = normalizeCatalogText(payload.name);
      const normalizedCode = normalizeLegacyCode(payload.legacy_code);
      if (!normalizedName) throw new PurchaseCommandError("invalid-catalog-product", 400, "The product name is invalid.");
      const nameKeyId = productUniqueKeyId({brandId: payload.brand_id, keyType: "name", normalizedValue: normalizedName});
      const codeKeyId = normalizedCode ? productUniqueKeyId({brandId: payload.brand_id, keyType: "legacy_code", normalizedValue: normalizedCode}) : undefined;
      const nameKeyRef = firestore.collection(COLLECTIONS.uniqueProductKeys).doc(nameKeyId);
      const codeKeyRef = codeKeyId ? firestore.collection(COLLECTIONS.uniqueProductKeys).doc(codeKeyId) : null;
      const auditRef = firestore.collection(COLLECTIONS.productAudits).doc(randomUUID());
      const [brand, group, nameKey, codeKey] = await Promise.all([
        transaction.get(brandRef), transaction.get(groupRef), transaction.get(nameKeyRef),
        codeKeyRef ? transaction.get(codeKeyRef) : Promise.resolve(null),
      ]);
      assertCatalogBrand(brand, payload.brand_id);
      assertCatalogGroup(group, payload.brand_id);
      assertCatalogKeyAvailable(nameKey, productRef.id);
      if (codeKey) assertCatalogKeyAvailable(codeKey, productRef.id);
      const product = compact({
        id: productRef.id, brand_id: payload.brand_id, group_id: payload.group_id,
        name: payload.name, normalized_name: normalizedName, legacy_code: payload.legacy_code,
        units: payload.units, primary_unit_id: payload.primary_unit_id, active: true, version: 1,
        name_unique_key_id: nameKeyId, legacy_code_unique_key_id: codeKeyId,
        source_metadata: payload.source_metadata || {}, last_audit_event_id: auditRef.id,
        created_by: actor.uid, created_by_name: actor.name, created_at: timestamp,
        updated_by: actor.uid, updated_by_name: actor.name, updated_at: timestamp,
      });
      transaction.set(productRef, product);
      transaction.set(nameKeyRef, uniqueKeyData({
        id: nameKeyId, brandId: payload.brand_id, keyType: "name", normalizedValue: normalizedName,
        productId: productRef.id, actor, timestamp,
      }));
      if (codeKeyRef) transaction.set(codeKeyRef, uniqueKeyData({
        id: codeKeyId, brandId: payload.brand_id, keyType: "legacy_code", normalizedValue: normalizedCode,
        productId: productRef.id, actor, timestamp,
      }));
      transaction.set(auditRef, auditData({
        id: auditRef.id, entityType: "product", entityId: productRef.id, brandId: payload.brand_id,
        action: "created", actor, timestamp, after: catalogProductSnapshot(product),
      }));
      return {statusCode: 201, responseData: {product_id: productRef.id, version: 1}};
    },
  });
}

async function updateCatalogProduct({firestore, actorUid, productId, payload, idempotencyKey, timestamp, randomUUID}) {
  const requestHash = canonicalRequestHash({product_id: productId, ...payload});
  return runIdempotent({
    firestore, command: "update_catalog_product", actorUid,
    expectedRole: ["collector", "accountant"], idempotencyKey, requestHash, timestamp,
    execute: async (transaction, actor) => {
      const productRef = firestore.collection(COLLECTIONS.products).doc(productId);
      const productSnapshot = await transaction.get(productRef);
      const current = productSnapshot.data();
      if (!productSnapshot.exists) throw new PurchaseCommandError("product-not-found", 404, "The product was not found.");
      if (current.active !== true) throw new PurchaseCommandError("product-archived", 409, "Archived products must be reactivated before editing.");
      const brandId = catalogString(current.brand_id, "product.brand_id", 128);
      if (payload.source_metadata !== undefined && !sameCanonicalJson(payload.source_metadata, current.source_metadata || {})) {
        throw new PurchaseCommandError("catalog-provenance-immutable", 409, "Product source metadata cannot be changed.");
      }
      const normalizedName = normalizeCatalogText(payload.name);
      const normalizedCode = normalizeLegacyCode(payload.legacy_code);
      const nameKeyId = productUniqueKeyId({brandId, keyType: "name", normalizedValue: normalizedName});
      const codeKeyId = normalizedCode ? productUniqueKeyId({brandId, keyType: "legacy_code", normalizedValue: normalizedCode}) : undefined;
      const groupRef = firestore.collection(COLLECTIONS.groups).doc(payload.group_id);
      const nameKeyRef = firestore.collection(COLLECTIONS.uniqueProductKeys).doc(nameKeyId);
      const codeKeyRef = codeKeyId ? firestore.collection(COLLECTIONS.uniqueProductKeys).doc(codeKeyId) : null;
      const auditRef = firestore.collection(COLLECTIONS.productAudits).doc(randomUUID());
      const [group, nameKey, codeKey] = await Promise.all([
        transaction.get(groupRef), transaction.get(nameKeyRef), codeKeyRef ? transaction.get(codeKeyRef) : Promise.resolve(null),
      ]);
      assertCatalogGroup(group, brandId);
      assertCatalogKeyAvailable(nameKey, productId);
      if (codeKey) assertCatalogKeyAvailable(codeKey, productId);
      const version = (Number.isSafeInteger(current.version) ? current.version : 1) + 1;
      const after = compact({
        ...current, group_id: payload.group_id, name: payload.name, normalized_name: normalizedName,
        legacy_code: payload.legacy_code, units: payload.units, primary_unit_id: payload.primary_unit_id,
        name_unique_key_id: nameKeyId, legacy_code_unique_key_id: codeKeyId, version,
        last_audit_event_id: auditRef.id, updated_by: actor.uid, updated_by_name: actor.name, updated_at: timestamp,
      });
      transaction.set(productRef, after);
      transaction.set(nameKeyRef, uniqueKeyData({
        id: nameKeyId, brandId, keyType: "name", normalizedValue: normalizedName, productId, actor, timestamp,
      }));
      if (codeKeyRef) transaction.set(codeKeyRef, uniqueKeyData({
        id: codeKeyId, brandId, keyType: "legacy_code", normalizedValue: normalizedCode, productId, actor, timestamp,
      }));
      transaction.set(auditRef, auditData({
        id: auditRef.id, entityType: "product", entityId: productId, brandId,
        action: current.group_id === payload.group_id ? "updated" : "recategorized", actor, timestamp,
        before: catalogProductSnapshot(current), after: catalogProductSnapshot(after),
      }));
      return {statusCode: 200, responseData: {product_id: productId, version}};
    },
  });
}

async function changeCatalogProductLifecycle({firestore, actorUid, productId, payload, idempotencyKey, timestamp, randomUUID, active}) {
  const requestHash = canonicalRequestHash({product_id: productId, active, ...payload});
  return runIdempotent({
    firestore, command: active ? "reactivate_catalog_product" : "archive_catalog_product", actorUid,
    expectedRole: ["collector", "accountant"], idempotencyKey, requestHash, timestamp,
    execute: async (transaction, actor) => {
      const productRef = firestore.collection(COLLECTIONS.products).doc(productId);
      const productSnapshot = await transaction.get(productRef);
      const current = productSnapshot.data();
      if (!productSnapshot.exists) throw new PurchaseCommandError("product-not-found", 404, "The product was not found.");
      if (current.active === active) throw new PurchaseCommandError("invalid-state", 409, "The product is already in that state.");
      const brandId = catalogString(current.brand_id, "product.brand_id", 128);
      const keyIds = [current.name_unique_key_id, current.legacy_code_unique_key_id].filter(Boolean);
      const keyRefs = keyIds.map((keyId) => firestore.collection(COLLECTIONS.uniqueProductKeys).doc(keyId));
      const keySnapshots = await Promise.all(keyRefs.map((reference) => transaction.get(reference)));
      keySnapshots.forEach((snapshot) => assertCatalogKeyAvailable(snapshot, productId));
      const auditRef = firestore.collection(COLLECTIONS.productAudits).doc(randomUUID());
      const version = (Number.isSafeInteger(current.version) ? current.version : 1) + 1;
      const after = compact({
        ...current, active, version, last_audit_event_id: auditRef.id,
        updated_by: actor.uid, updated_by_name: actor.name, updated_at: timestamp,
        archived_by: active ? undefined : actor.uid,
        archived_by_name: active ? undefined : actor.name,
        archived_at: active ? undefined : timestamp,
      });
      transaction.set(productRef, after);
      keyRefs.forEach((reference) => transaction.set(reference, {
        active, updated_by: actor.uid, updated_at: timestamp,
      }, {merge: true}));
      transaction.set(auditRef, auditData({
        id: auditRef.id, entityType: "product", entityId: productId, brandId,
        action: active ? "reactivated" : "archived", actor, timestamp,
        before: catalogProductSnapshot(current), after: catalogProductSnapshot(after), reason: payload.reason,
      }));
      return {statusCode: 200, responseData: {product_id: productId, version}};
    },
  });
}

function accountingProfileDocumentId(productId, branchId) {
  return `${productId}__${branchId}`;
}

function accountingProfileData({
  productId, brandId, branchId, reference, syncState, actor, timestamp, auditId, notes,
}) {
  const id = accountingProfileDocumentId(productId, branchId);
  return compact({
    id,
    product_id: productId,
    brand_id: brandId,
    branch_id: branchId,
    accounting_reference: reference,
    sync_state: syncState || "not_synced",
    notes,
    created_by: actor.uid,
    created_at: timestamp,
    updated_by: actor.uid,
    updated_at: timestamp,
    last_audit_event_id: auditId,
  });
}

async function reviewProductTask({
  firestore, actorUid, taskId, payload, idempotencyKey, timestamp, randomUUID,
}) {
  const productRef = firestore.collection(COLLECTIONS.products).doc();
  const requestHash = canonicalRequestHash({task_id: taskId, ...payload});
  return runIdempotent({
    firestore,
    command: `review_product_${payload.action}`,
    actorUid,
    // Catalog review is shared with the General Manager, but an accounting
    // reference is owned by the accountant of the receiving branch.
    expectedRole: payload.action === "mark_synchronized" ?
      ["accountant"] : ["collector", "accountant"],
    idempotencyKey,
    requestHash,
    timestamp,
    execute: async (transaction, actor) => {
      const taskRef = firestore.collection(COLLECTIONS.reviewTasks).doc(taskId);
      const taskSnapshot = await transaction.get(taskRef);
      if (!taskSnapshot.exists) {
        throw new PurchaseCommandError("review-task-not-found", 404, "The review task was not found.");
      }
      const task = taskSnapshot.data();
      const invoiceRef = firestore.collection(COLLECTIONS.invoices).doc(String(task.invoice_id || ""));
      const invoiceSnapshot = await transaction.get(invoiceRef);
      const invoice = requireInvoice(invoiceSnapshot, invoiceRef.id);
      requireNoPendingAmendment(invoice);
      if (invoice.revision !== payload.expected_invoice_revision) {
        throw new PurchaseCommandError("stale-revision", 409, "The invoice revision has changed.");
      }
      const itemRef = itemsCollection(invoiceRef).doc(String(task.item_id || ""));
      const itemSnapshot = await transaction.get(itemRef);
      if (!itemSnapshot.exists) {
        throw new PurchaseCommandError("review-task-invalid", 409, "The linked item is unavailable.");
      }
      const item = itemSnapshot.data();
      assertPublicItem(invoice, item, itemRef.id);
      assertReviewTask(task, taskId, invoice, item, payload.expected_revision);
      const priceRef = firestore.collection(COLLECTIONS.prices).doc(invoice.id);
      const priceSnapshot = await transaction.get(priceRef);
      const price = priceSnapshot.data();

      const pendingActions = new Set([
        "link_existing", "create_product", "request_clarification", "update_details", "reject_material",
      ]);
      if (pendingActions.has(payload.action) && task.status !== REVIEW_STATUS.pending) {
        throw new PurchaseCommandError("invalid-state", 409, "The task is not pending review.");
      }
      if (payload.action === "return_to_pending" && task.status !== REVIEW_STATUS.clarification) {
        throw new PurchaseCommandError("invalid-state", 409, "The task is not awaiting clarification.");
      }
      if (payload.action === "mark_synchronized" &&
          ![REVIEW_STATUS.linked, REVIEW_STATUS.created].includes(task.status)) {
        throw new PurchaseCommandError("invalid-state", 409, "The task has not been resolved.");
      }

      let selectedProduct;
      let selectedGroup;
      let selectedUnit;
      let selectedProductRef;
      let groupRef;
      let createGroup = false;
      let groupAuditRef;
      let nameKeyRef;
      let codeKeyRef;
      let nameKeySnapshot;
      let codeKeySnapshot;
      let productAuditRef;
      let accountingAuditRef;
      let accountingProfileRef;
      let accountingProfileSnapshot;

      if (payload.action === "link_existing") {
        selectedProductRef = firestore.collection(COLLECTIONS.products).doc(payload.product_id);
        const selectedProductSnapshot = await transaction.get(selectedProductRef);
        selectedProduct = selectedProductSnapshot.data();
        if (!selectedProductSnapshot.exists || selectedProduct?.id !== payload.product_id ||
            selectedProduct.brand_id !== invoice.receiving_brand_id || selectedProduct.active !== true) {
          throw new PurchaseCommandError("product-brand-mismatch", 403, "The selected product is invalid.");
        }
        groupRef = firestore.collection(COLLECTIONS.groups).doc(String(selectedProduct.group_id || ""));
        const groupSnapshot = await transaction.get(groupRef);
        selectedGroup = groupSnapshot.data();
        selectedUnit = catalogUnit(selectedProduct, payload.unit_id);
        catalogSnapshot(
            selectedProduct, selectedGroup, selectedUnit, invoice.receiving_brand_id,
        );
      }

      if (payload.action === "create_product") {
        // This route is also publicly callable by an authenticated reviewer,
        // so it must use the same deep validation as catalog management.
        const validatedUnits = validateCatalogUnits(payload.units, payload.primary_unit_id);
        payload = {...payload, units: validatedUnits.units, primary_unit_id: validatedUnits.primaryUnitId};
        const requestedGroupId = payload.group_id ||
          (task.original_group_text === "" ? uncategorizedGroupId(invoice.receiving_brand_id) : "");
        if (!requestedGroupId) {
          throw new PurchaseCommandError("group-required", 400, "A reviewed product group is required.");
        }
        groupRef = firestore.collection(COLLECTIONS.groups).doc(requestedGroupId);
        const groupSnapshot = await transaction.get(groupRef);
        selectedGroup = groupSnapshot.data();
        if (!groupSnapshot.exists && requestedGroupId === uncategorizedGroupId(invoice.receiving_brand_id)) {
          createGroup = true;
          groupAuditRef = firestore.collection(COLLECTIONS.productAudits).doc(randomUUID());
          selectedGroup = {
            id: requestedGroupId,
            brand_id: invoice.receiving_brand_id,
            name: "غير مصنف",
            normalized_name: normalizeCatalogText("غير مصنف"),
            is_system_group: true,
            system_key: "uncategorized",
            active: true,
            created_by: actor.uid,
            created_by_name: actor.name,
            created_at: timestamp,
            updated_by: actor.uid,
            updated_by_name: actor.name,
            updated_at: timestamp,
            last_audit_event_id: groupAuditRef.id,
          };
        } else if (!groupSnapshot.exists || selectedGroup?.brand_id !== invoice.receiving_brand_id ||
            selectedGroup.active !== true) {
          throw new PurchaseCommandError("group-invalid", 409, "The selected group is invalid.");
        }
        const normalizedName = normalizeCatalogText(payload.material_name);
        if (!normalizedName) {
          throw new PurchaseCommandError(
              "invalid-argument", 400, "The normalized product name is invalid.",
          );
        }
        const normalizedCode = normalizeLegacyCode(payload.legacy_code);
        const nameKeyId = productUniqueKeyId({
          brandId: invoice.receiving_brand_id,
          keyType: "name",
          normalizedValue: normalizedName,
        });
        const codeKeyId = normalizedCode ? productUniqueKeyId({
          brandId: invoice.receiving_brand_id,
          keyType: "legacy_code",
          normalizedValue: normalizedCode,
        }) : null;
        nameKeyRef = firestore.collection(COLLECTIONS.uniqueProductKeys).doc(nameKeyId);
        codeKeyRef = codeKeyId ? firestore.collection(COLLECTIONS.uniqueProductKeys).doc(codeKeyId) : null;
        nameKeySnapshot = await transaction.get(nameKeyRef);
        codeKeySnapshot = codeKeyRef ? await transaction.get(codeKeyRef) : null;
        if (nameKeySnapshot.exists || codeKeySnapshot?.exists) {
          throw new PurchaseCommandError("catalog-duplicate", 409, "A normalized duplicate product exists.");
        }
        productAuditRef = firestore.collection(COLLECTIONS.productAudits).doc(randomUUID());
        selectedProductRef = productRef;
        selectedProduct = compact({
          id: productRef.id,
          brand_id: invoice.receiving_brand_id,
          group_id: requestedGroupId,
          name: payload.material_name,
          normalized_name: normalizedName,
          legacy_code: payload.legacy_code,
          units: payload.units,
          primary_unit_id: payload.primary_unit_id,
          active: true,
          version: 1,
          name_unique_key_id: nameKeyId,
          legacy_code_unique_key_id: codeKeyId || undefined,
          last_audit_event_id: productAuditRef.id,
          created_by: actor.uid,
          created_by_name: actor.name,
          created_at: timestamp,
          updated_by: actor.uid,
          updated_by_name: actor.name,
          updated_at: timestamp,
        });
        selectedUnit = catalogUnit(selectedProduct, payload.primary_unit_id);
      }

      if (payload.action === "mark_synchronized") {
        selectedProductRef = firestore.collection(COLLECTIONS.products).doc(task.canonical_product_id);
        const selectedProductSnapshot = await transaction.get(selectedProductRef);
        selectedProduct = selectedProductSnapshot.data();
        if (!selectedProductSnapshot.exists || selectedProduct?.brand_id !== invoice.receiving_brand_id) {
          throw new PurchaseCommandError("product-brand-mismatch", 409, "The resolved product is unavailable.");
        }
      }

      const profileProductId = selectedProduct?.id;
      if (profileProductId && payload.action === "mark_synchronized") {
        accountingProfileRef = firestore.collection(COLLECTIONS.accountingProfiles).doc(
            accountingProfileDocumentId(profileProductId, invoice.receiving_branch_id),
        );
        accountingProfileSnapshot = await transaction.get(accountingProfileRef);
        accountingAuditRef = firestore.collection(COLLECTIONS.productAudits).doc(randomUUID());
      }

      let nextStatus = task.status;
      let actionName;
      let canonical;
      if (payload.action === "request_clarification") {
        nextStatus = REVIEW_STATUS.clarification;
        actionName = "clarification_requested";
      } else if (payload.action === "reject_material") {
        nextStatus = REVIEW_STATUS.rejected;
        actionName = "material_rejected";
      } else if (payload.action === "update_details") {
        // Keep the invoice's source snapshot immutable. The reviewed values
        // belong to the task until the reviewer selects or creates the
        // canonical catalog material.
        nextStatus = REVIEW_STATUS.pending;
        actionName = "review_details_updated";
      } else if (payload.action === "return_to_pending") {
        nextStatus = REVIEW_STATUS.pending;
        actionName = "clarification_returned";
      } else if (payload.action === "link_existing") {
        nextStatus = REVIEW_STATUS.linked;
        actionName = "linked_existing_product";
        canonical = catalogSnapshot(
            selectedProduct, selectedGroup, selectedUnit, invoice.receiving_brand_id,
        );
      } else if (payload.action === "create_product") {
        nextStatus = REVIEW_STATUS.created;
        actionName = "created_catalog_product";
        canonical = catalogSnapshot(
            selectedProduct, selectedGroup, selectedUnit, invoice.receiving_brand_id,
        );
      } else {
        nextStatus = REVIEW_STATUS.synchronized;
        actionName = "marked_synchronized";
        canonical = {
          canonical_product_id: item.canonical_product_id,
          canonical_product_version: item.canonical_product_version,
          canonical_product_name: item.canonical_product_name,
          canonical_product_legacy_code: item.canonical_product_legacy_code,
          canonical_group_id: item.canonical_group_id,
          canonical_group_name: item.canonical_group_name,
          canonical_group_legacy_code: item.canonical_group_legacy_code,
          canonical_unit_id: item.canonical_unit_id,
          canonical_unit_value: item.canonical_unit_value,
          canonical_unit_raw_value: item.canonical_unit_raw_value,
        };
      }

      const nextTaskRevision = task.revision + 1;
      const nextInvoiceRevision = invoice.revision + 1;
      const nextItem = compact({
        ...item,
        ...(canonical || {}),
        invoice_revision: nextInvoiceRevision,
        review_status: nextStatus,
      });
      const allItems = await readItems(transaction, invoiceRef, invoice);
      const nextItems = allItems.map((entry) => entry.item_id === item.item_id ? nextItem : entry);
      const nextDigest = purchaseItemDigest(nextItems);

      let lateMemory = [];
      let lateLatestSnapshots = [];
      // Append price memory only when an unmatched item receives its first
      // canonical identity. Follow-up actions such as synchronization must not
      // attempt to recreate the immutable history event.
      if (canonical && !item.canonical_product_id && price?.pricing_state === "confirmed") {
        const protectedItem = Array.isArray(price.items) ?
          price.items.find((entry) => entry.item_id === item.item_id) : null;
        if (!protectedItem || typeof protectedItem.unit_price !== "number") {
          throw new PurchaseCommandError("price-snapshot-invalid", 409, "The price snapshot is invalid.");
        }
        lateMemory = priceMemoryEntries(firestore, invoice.id, [{
          ...protectedItem,
          ...canonical,
          receiving_brand_id: invoice.receiving_brand_id,
        }], invoice.currency);
        lateLatestSnapshots = await Promise.all(lateMemory.map((entry) => transaction.get(entry.latestRef)));
        lateLatestSnapshots.forEach((snapshot, index) =>
          validateLatest(snapshot, lateMemory[index], invoice.currency));
        const historySnapshots = await Promise.all(
            lateMemory.map((entry) => transaction.get(entry.historyRef)),
        );
        if (historySnapshots.some((snapshot) => snapshot.exists)) {
          throw new PurchaseCommandError("price-history-conflict", 409, "A price history event exists.");
        }
      }

      if (createGroup) {
        transaction.set(groupRef, selectedGroup);
        transaction.set(groupAuditRef, auditData({
          id: groupAuditRef.id,
          entityType: "product_group",
          entityId: selectedGroup.id,
          brandId: invoice.receiving_brand_id,
          action: "system_group_created",
          actor,
          timestamp,
          after: groupAuditSnapshot(selectedGroup),
        }));
      }
      if (payload.action === "create_product") {
        transaction.set(selectedProductRef, selectedProduct);
        transaction.set(nameKeyRef, uniqueKeyData({
          id: nameKeyRef.id,
          brandId: invoice.receiving_brand_id,
          keyType: "name",
          normalizedValue: selectedProduct.normalized_name,
          productId: selectedProduct.id,
          actor,
          timestamp,
        }));
        if (codeKeyRef) {
          transaction.set(codeKeyRef, uniqueKeyData({
            id: codeKeyRef.id,
            brandId: invoice.receiving_brand_id,
            keyType: "legacy_code",
            normalizedValue: normalizeLegacyCode(selectedProduct.legacy_code),
            productId: selectedProduct.id,
            actor,
            timestamp,
          }));
        }
        transaction.set(productAuditRef, auditData({
          id: productAuditRef.id,
          entityType: "product",
          entityId: selectedProduct.id,
          brandId: invoice.receiving_brand_id,
          action: "created",
          actor,
          timestamp,
          after: productAuditSnapshot(selectedProduct),
        }));
      }
      if (accountingProfileRef) {
        const current = accountingProfileSnapshot.data();
        const reference = payload.accounting_reference || current?.accounting_reference;
        const syncState = "synced";
        const profile = compact({
          ...accountingProfileData({
            productId: selectedProduct.id,
            brandId: invoice.receiving_brand_id,
            branchId: invoice.receiving_branch_id,
            reference,
            syncState,
            actor,
            timestamp,
            auditId: accountingAuditRef.id,
            notes: current?.notes,
          }),
          created_by: current?.created_by || actor.uid,
          created_at: current?.created_at || timestamp,
        });
        transaction.set(accountingProfileRef, profile);
        transaction.set(accountingAuditRef, compact({
          id: accountingAuditRef.id,
          entity_type: "product_accounting_profile",
          entity_id: selectedProduct.id,
          brand_id: invoice.receiving_brand_id,
          action: current ? "updated" : "created",
          ...(current ? {before: current} : {}),
          after: profile,
          actor_uid: actor.uid,
          actor_name: actor.name,
          actor_role: actor.role,
          created_at: timestamp,
        }));
      }

      transaction.update(taskRef, compact({
        status: nextStatus,
        revision: nextTaskRevision,
        canonical_product_id: canonical?.canonical_product_id || task.canonical_product_id,
        canonical_product_version: canonical?.canonical_product_version || task.canonical_product_version,
        canonical_product_name: canonical?.canonical_product_name || task.canonical_product_name,
        canonical_unit_id: canonical?.canonical_unit_id || task.canonical_unit_id,
        canonical_unit_value: canonical?.canonical_unit_value || task.canonical_unit_value,
        ...(payload.action === "update_details" ? {
          reviewed_material_name: payload.material_name,
          reviewed_group_text: payload.group_text,
          reviewed_unit_text: payload.unit_text,
        } : {}),
        accounting_reference: payload.accounting_reference || task.accounting_reference,
        sync_state: payload.action === "mark_synchronized" ? "synced" :
          (payload.sync_state || task.sync_state),
        updated_by: actor.uid,
        updated_by_name: actor.name,
        updated_at: timestamp,
        history: taskHistory(task, actionName, actor, timestamp, payload.note, {
          before_status: task.status,
          after_status: nextStatus,
          canonical_product_id: canonical?.canonical_product_id,
        }),
      }));
      transaction.set(itemRef, nextItem);
      transaction.update(invoiceRef, {
        revision: nextInvoiceRevision,
        item_digest: nextDigest,
        last_updated: timestamp,
      });
      if (priceSnapshot.exists && price?.locked !== true) {
        const update = {invoice_revision: nextInvoiceRevision, item_digest: nextDigest};
        if (canonical && price.pricing_state === "confirmed") {
          update.items = price.items.map((entry) => entry.item_id === item.item_id ? compact({
            ...entry,
            canonical_product_id: canonical.canonical_product_id,
            canonical_product_version: canonical.canonical_product_version,
            canonical_unit_id: canonical.canonical_unit_id,
            canonical_unit_value: canonical.canonical_unit_value,
          }) : entry);
        }
        transaction.update(priceRef, update);
      }
      if (lateMemory.length > 0) {
        const priceActor = {
          uid: String(price.confirmed_by || invoice.created_by),
          name: String(price.confirmed_by_name || invoice.created_by_name),
          role: String(price.confirmed_by_role || invoice.created_by_role),
        };
        writePriceMemory(
            transaction, lateMemory, lateLatestSnapshots, invoice.currency,
            invoice.id, invoice.purchase_number, priceActor, timestamp,
        );
      }
      const publicEventDetails = payload.action === "request_clarification" ? {
        action: "purchase_material_clarification_requested",
        message: "طلب المحاسب توضيح بيانات مادة في فاتورة المشتريات.",
      } : payload.action === "reject_material" ? {
        action: "purchase_material_rejected",
        message: "رُفضت مادة من فاتورة المشتريات وتحتاج الفاتورة إلى معالجة قبل الترحيل.",
      } : payload.action === "return_to_pending" ? {
        action: "purchase_material_review_resumed",
        message: "أعيدت مادة فاتورة المشتريات إلى قائمة المراجعة.",
      } : payload.action === "mark_synchronized" ? {
        action: "purchase_material_synchronized",
        message: "تم تأكيد مزامنة مادة فاتورة المشتريات محاسبيًا.",
      } : payload.action === "update_details" ? {
        action: "purchase_material_review_details_updated",
        message: "تم تعديل معلومات المادة قبل اتخاذ قرار ربطها بالكتالوج.",
      } : {
        action: "purchase_material_reconciled",
        message: invoice.status === STATUS.postedToAccounting ?
          "تمت مطابقة مادة الفاتورة بعد الترحيل دون تغيير البيانات المالية التاريخية." :
          "تمت مطابقة مادة فاتورة المشتريات مع الكتالوج.",
      };
      const publicEvent = eventData(
          publicEventDetails.action,
          publicEventDetails.message,
          actor,
          timestamp,
      );
      writeEvent(transaction, firestore, {
        invoice,
        event: publicEvent,
        revision: nextInvoiceRevision,
        suffix: taskId,
      });
      return {
        statusCode: 200,
        responseData: {
          ...responseFor(invoice.id, invoice.status, nextInvoiceRevision),
          task_id: taskId,
          task_status: nextStatus,
          task_revision: nextTaskRevision,
          ...(canonical?.canonical_product_id ? {product_id: canonical.canonical_product_id} : {}),
        },
      };
    },
  });
}

async function syncProductBranchAccounting({
  firestore, actorUid, productId, payload, idempotencyKey, timestamp, randomUUID,
}) {
  const profileId = accountingProfileDocumentId(productId, payload.branch_id);
  return runIdempotent({
    firestore,
    command: "sync_product_branch_accounting",
    actorUid,
    expectedRole: ["accountant"],
    idempotencyKey,
    requestHash: canonicalRequestHash({product_id: productId, ...payload}),
    timestamp,
    execute: async (transaction, actor) => {
      const productRef = firestore.collection(COLLECTIONS.products).doc(productId);
      const branchRef = firestore.collection(COLLECTIONS.branches).doc(payload.branch_id);
      const profileRef = firestore.collection(COLLECTIONS.accountingProfiles).doc(profileId);
      const auditRef = firestore.collection(COLLECTIONS.productAudits).doc(randomUUID());
      const [productSnapshot, branchSnapshot, profileSnapshot] = await Promise.all([
        transaction.get(productRef),
        transaction.get(branchRef),
        transaction.get(profileRef),
      ]);
      const product = productSnapshot.data();
      const branch = cleanBranch(branchSnapshot, payload.branch_id);
      if (!productSnapshot.exists || product?.active !== true ||
          product.brand_id !== branch.brandId) {
        throw new PurchaseCommandError(
            "product-branch-mismatch", 409, "The product is not available to this branch.",
        );
      }
      const current = profileSnapshot.data();
      const profile = compact({
        ...accountingProfileData({
          productId,
          brandId: branch.brandId,
          branchId: branch.id,
          reference: payload.accounting_reference,
          syncState: "synced",
          actor,
          timestamp,
          auditId: auditRef.id,
          notes: payload.notes || current?.notes,
        }),
        created_by: current?.created_by || actor.uid,
        created_at: current?.created_at || timestamp,
      });
      transaction.set(profileRef, profile);
      transaction.set(auditRef, compact({
        id: auditRef.id,
        entity_type: "product_branch_accounting_profile",
        entity_id: profileId,
        brand_id: branch.brandId,
        action: current ? "updated" : "created",
        ...(current ? {before: current} : {}),
        after: profile,
        actor_uid: actor.uid,
        actor_name: actor.name,
        actor_role: actor.role,
        created_at: timestamp,
      }));
      return {
        statusCode: 200,
        responseData: {
          invoice_id: "",
          purchase_number: "",
          status: "",
          revision: 0,
          product_id: productId,
          branch_id: branch.id,
          sync_state: "synced",
        },
      };
    },
  });
}

function approximatelyEqual(left, right) {
  if (left === right) return true;
  const scale = Math.max(1, Math.abs(left), Math.abs(right));
  return Math.abs(left - right) <= Number.EPSILON * scale * 2;
}

function publicActor(actor) {
  return {uid: actor.uid, name: actor.name, role: actor.role};
}

function requiredSingleApprover(actors, role) {
  if (actors.length !== 1) {
    throw new PurchaseCommandError(
        `${role}-approver-ambiguous`,
        409,
        `Exactly one active ${role} approver must be configured.`,
    );
  }
  return actors[0];
}

function amendmentChangesForInvoice(invoice, changes) {
  return Object.fromEntries(Object.entries(changes).map(([field, after]) => [
    field,
    {before: invoice[field] ?? null, after},
  ]));
}

// The people who must consent to a change are the people who have actually
// worked on the invoice. A new invoice therefore remains directly editable by
// its creator, while every later participant is preserved as an approver.
function amendmentParticipants(invoice) {
  const participants = new Map();
  const add = (uid, name, role) => {
    const cleanUid = String(uid || "").trim();
    const cleanRole = String(role || "").trim();
    if (!cleanUid || !OPERATIONAL_ROLES.has(cleanRole) || participants.has(cleanUid)) return;
    participants.set(cleanUid, {
      uid: cleanUid,
      name: String(name || cleanUid),
      role: cleanRole,
    });
  };
  add(invoice.created_by, invoice.created_by_name, invoice.created_by_role);
  add(invoice.receipt_confirmed_by, invoice.receipt_confirmed_by_name, "manager");
  for (const event of Array.isArray(invoice.history) ? invoice.history : []) {
    if (String(event?.action || "").startsWith("purchase_amendment_")) continue;
    add(event?.actor_id, event?.actor_name, event?.actor_role);
  }
  return [...participants.values()].map(publicActor);
}

function assertAmendment(amendment, amendmentId, invoice) {
  const itemChangeCount = amendment?.item_change_count ?? 0;
  const hasItemChanges = amendment?.has_item_changes === true;
  if (!amendment || amendment.id !== amendmentId ||
      amendment.invoice_id !== invoice.id ||
      amendment.invoice_revision !== invoice.revision ||
      amendment.status !== "pending" ||
      !Array.isArray(amendment.required_approvers) ||
      amendment.required_approvers.length < 1 ||
      !Array.isArray(amendment.approvals) ||
      !amendment.changes || typeof amendment.changes !== "object" ||
      !Number.isSafeInteger(itemChangeCount) ||
      itemChangeCount < 0 || itemChangeCount > 50 ||
      (hasItemChanges !== (itemChangeCount > 0)) ||
      (hasItemChanges &&
        (typeof amendment.item_change_digest !== "string" ||
          !/^[a-f0-9]{64}$/.test(amendment.item_change_digest))) ||
      typeof amendment.reason !== "string" || !amendment.reason) {
    throw new PurchaseCommandError(
        "amendment-invalid", 409, "The amendment request is invalid.",
    );
  }
  const requiredIds = amendment.required_approvers.map((entry) => entry?.uid);
  if (requiredIds.some((uid) => typeof uid !== "string" || !uid) ||
      new Set(requiredIds).size !== requiredIds.length ||
      amendment.approvals.some((entry) => !requiredIds.includes(entry?.uid)) ||
      new Set(amendment.approvals.map((entry) => entry.uid)).size !== amendment.approvals.length) {
    throw new PurchaseCommandError(
        "amendment-invalid", 409, "The amendment approval record is invalid.",
    );
  }
}

function amendmentResponse(invoice, amendmentId, status = "pending", amendment) {
  return {
    ...responseFor(
        invoice.id, invoice.status, invoice.revision, invoice.purchase_number,
    ),
    amendment_id: amendmentId,
    amendment_status: status,
    ...(amendment ? {
      amendment_required_approver_count: amendment.required_approvers.length,
      amendment_approval_count: amendment.approvals.length,
    } : {}),
  };
}

function amendmentPriceDocument({
  amendmentRef, invoice, actor, priceItems, salePriceItems, price, timestamp, currency,
}) {
  const existing = new Map(
      (Array.isArray(price?.provisional_items) ? price.provisional_items : [])
          .filter((entry) => entry && typeof entry.item_id === "string" &&
              typeof entry.unit_price === "number")
          .map((entry) => [entry.item_id, entry.unit_price]),
  );
  return {
    id: amendmentRef.id,
    amendment_id: amendmentRef.id,
    invoice_id: invoice.id,
    invoice_revision: invoice.revision,
    currency: currency || invoice.currency,
    price_items: priceItems.map((entry) => ({
      item_id: entry.item_id,
      old_unit_price: existing.get(entry.item_id) ?? null,
      new_unit_price: entry.unit_price,
    })),
    sale_price_items: (salePriceItems || []).map((entry) => ({
      item_id: entry.item_id,
      old_unit_price: (price.sale_prices || []).find((old) => old.item_id === entry.item_id)?.unit_price ?? null,
      new_unit_price: entry.unit_price,
    })),
    created_by: actor.uid,
    created_by_name: actor.name,
    created_by_role: actor.role,
    created_at: timestamp,
  };
}

async function createPurchaseAmendment({
  firestore, actorUid, invoiceId, payload, idempotencyKey, timestamp,
}) {
  const invoiceRef = firestore.collection(COLLECTIONS.invoices).doc(invoiceId);
  const amendmentRef = firestore.collection(COLLECTIONS.amendments).doc();
  const amendmentPriceRef = firestore.collection(COLLECTIONS.amendmentPrices).doc(amendmentRef.id);
  const requestHash = canonicalRequestHash({invoice_id: invoiceId, ...payload});
  return runIdempotent({
    firestore,
    command: "create_purchase_amendment",
    actorUid,
    expectedRole: ["manager", "collector", "accountant"],
    idempotencyKey,
    requestHash,
    timestamp,
    execute: async (transaction, actor) => {
      const invoiceSnapshot = await transaction.get(invoiceRef);
      const invoice = requireInvoice(invoiceSnapshot, invoiceId);
      requireAmendableState(invoice, payload.expected_revision);
      if (invoice.open_amendment_id) {
        throw new PurchaseCommandError(
            "active-amendment-exists", 409, "An amendment is already pending.",
        );
      }
      if (payload.price_items && !["collector", "accountant"].includes(actor.role)) {
        throw new PurchaseCommandError(
            "forbidden", 403, "The role cannot propose protected prices.",
        );
      }
      const requiredApprovers = amendmentParticipants(invoice);
      const receivingManagerMayRequest = actor.role === "manager" &&
        actor.branchId === invoice.receiving_branch_id;
      if (!requiredApprovers.some((entry) => entry.uid === actor.uid) &&
          !receivingManagerMayRequest) {
        throw new PurchaseCommandError(
            "forbidden", 403, "Only a recorded participant may edit this invoice.",
        );
      }
      if (receivingManagerMayRequest &&
          !requiredApprovers.some((entry) => entry.uid === actor.uid)) {
        requiredApprovers.push(publicActor(actor));
      }
      const storedItems = await readItems(transaction, invoiceRef, invoice);
      const amendmentItems = await resolveAmendmentItems({
        transaction,
        firestore,
        invoice,
        invoiceItems: storedItems,
        amendmentRef,
        itemChanges: payload.item_changes,
      });
      const addedSalePriceItems = (payload.item_changes || []).flatMap((change, index) =>
        change.operation === "add" && change.sale_unit_price !== undefined ?
          [{item_id: amendmentItems[index].item_id, unit_price: change.sale_unit_price}] : []);
      const salePriceItems = [...(payload.sale_price_items || []), ...addedSalePriceItems];
      let price;
      if (payload.price_items || salePriceItems.length > 0) {
        const priceRef = firestore.collection(COLLECTIONS.prices).doc(invoiceId);
        const priceSnapshot = await transaction.get(priceRef);
        price = priceSnapshot.data();
        if (!priceSnapshot.exists || !hasOnlyKeys(price, PROTECTED_PRICE_KEYS) ||
            price.locked !== false || price.invoice_id !== invoiceId ||
            price.invoice_revision !== invoice.revision ||
            price.item_digest !== invoice.item_digest || price.currency !== invoice.currency ||
            !["initial", "provisional", "confirmed"].includes(price.pricing_state)) {
          throw new PurchaseCommandError(
              "price-snapshot-invalid", 409, "The protected price draft is invalid.",
          );
        }
        if (price.pricing_state === "confirmed") {
          assertProtectedPrice(invoice, storedItems, price);
        }
        const removedIds = new Set(amendmentItems
            .filter((item) => item.operation === "remove")
            .map((item) => item.item_id));
        const itemIds = new Set([
          ...storedItems.filter((item) => !removedIds.has(item.item_id)),
          ...amendmentItems.filter((item) => item.operation === "add"),
        ].map((item) => item.item_id));
        if ([...(payload.price_items || []), ...salePriceItems].some((entry) => !itemIds.has(entry.item_id))) {
          throw new PurchaseCommandError(
              "items-mismatch", 409, "A protected price item is invalid.",
          );
        }
      }
      const oldKeyId = supplierUniqueKey(invoice);
      const proposedSupplier = {
        supplier_name: payload.changes.supplier_name ?? invoice.supplier_name,
        supplier_invoice_number:
          payload.changes.supplier_invoice_number ?? invoice.supplier_invoice_number,
      };
      const newKeyId = supplierUniqueKey(proposedSupplier);
      const oldKeyRef = oldKeyId ?
        firestore.collection(COLLECTIONS.supplierKeys).doc(oldKeyId) : null;
      const newKeyRef = newKeyId ?
        firestore.collection(COLLECTIONS.supplierKeys).doc(newKeyId) : null;
      const newKeySnapshot = newKeyRef ? await transaction.get(newKeyRef) : null;
      if (newKeySnapshot?.exists && newKeySnapshot.data()?.invoice_id !== invoiceId) {
        throw new PurchaseCommandError(
            "duplicate-supplier-invoice", 409, "A matching supplier invoice already exists.",
        );
      }
      const event = eventData(
          "purchase_amendment_requested",
          "تم حفظ تعديل فاتورة المشتريات بانتظار اعتماد المشاركين.",
          actor,
          timestamp,
      );
      const requesterApproval = publicActor(actor);
      const amendment = {
        id: amendmentRef.id,
        invoice_id: invoice.id,
        invoice_revision: invoice.revision,
        status: "pending",
        reason: payload.reason,
        changes: amendmentChangesForInvoice(invoice, payload.changes),
        has_item_changes: amendmentItems.length > 0,
        item_change_count: amendmentItems.length,
        ...(amendmentItems.length > 0 ?
          {item_change_digest: amendmentItemDigest(amendmentItems)} : {}),
        includes_protected_price_changes: Boolean(payload.price_items || salePriceItems.length > 0),
        required_approvers: requiredApprovers,
        approvals: [requesterApproval],
        requested_by: actor.uid,
        requested_by_name: actor.name,
        requested_by_role: actor.role,
        requested_at: timestamp,
        updated_at: timestamp,
      };
      transaction.set(amendmentRef, amendment);
      amendmentItems.forEach((item) => {
        transaction.set(amendmentItemsCollection(amendmentRef).doc(item.id), item);
      });
      if (payload.price_items || salePriceItems.length > 0) {
        transaction.set(amendmentPriceRef, amendmentPriceDocument({
          amendmentRef, invoice, actor, priceItems: payload.price_items || [], salePriceItems, price, timestamp,
          currency: payload.changes.currency || invoice.currency,
        }));
      }
      transaction.update(invoiceRef, {
        open_amendment_id: amendmentRef.id,
        open_amendment_status: "pending",
        last_updated: timestamp,
        history: historyWithEvent(invoice, event),
      });
      writeEvent(transaction, firestore, {
        invoice, event, revision: invoice.revision, suffix: amendmentRef.id,
      });
      writeNotifications(transaction, firestore, {
        recipients: requiredApprovers,
        invoice,
        type: "purchase_amendment_requested",
        title: "يلزم اعتماد تعديل فاتورة مشتريات",
        message: `يوجد تعديل بانتظار اعتمادك على الفاتورة ${invoice.purchase_number}.`,
        revision: invoice.revision,
        timestamp,
        excludeUid: actor.uid,
      });
      return {
        statusCode: 201,
        responseData: amendmentResponse(invoice, amendmentRef.id, "pending", amendment),
      };
    },
  });
}

async function decidePurchaseAmendment({
  firestore, actorUid, invoiceId, amendmentId, payload, idempotencyKey, timestamp,
}) {
  const invoiceRef = firestore.collection(COLLECTIONS.invoices).doc(invoiceId);
  const amendmentRef = firestore.collection(COLLECTIONS.amendments).doc(amendmentId);
  const amendmentPriceRef = firestore.collection(COLLECTIONS.amendmentPrices).doc(amendmentId);
  const requestHash = canonicalRequestHash({
    invoice_id: invoiceId, amendment_id: amendmentId, ...payload,
  });
  return runIdempotent({
    firestore,
    command: "decide_purchase_amendment",
    actorUid,
    expectedRole: ["manager", "collector", "accountant"],
    idempotencyKey,
    requestHash,
    timestamp,
    execute: async (transaction, actor) => {
      const [invoiceSnapshot, amendmentSnapshot] = await Promise.all([
        transaction.get(invoiceRef), transaction.get(amendmentRef),
      ]);
      const invoice = requireInvoice(invoiceSnapshot, invoiceId);
      requireAmendableState(invoice, payload.expected_revision);
      const amendment = amendmentSnapshot.data();
      assertAmendment(amendment, amendmentId, invoice);
      if (invoice.open_amendment_id !== amendmentId ||
          invoice.open_amendment_status !== "pending") {
        throw new PurchaseCommandError(
            "active-amendment-mismatch", 409, "The invoice amendment state changed.",
        );
      }
      const approver = amendment.required_approvers.find((entry) => entry.uid === actor.uid);
      if (!approver) {
        throw new PurchaseCommandError(
            "forbidden", 403, "Only a required participant may decide this amendment.",
        );
      }
      const alreadyApproved = amendment.approvals.some((entry) => entry.uid === actor.uid);
      const allAlreadyApproved = amendment.required_approvers.every((entry) =>
        amendment.approvals.some((approval) => approval.uid === entry.uid));
      if (payload.decision === "apply") {
        if (!alreadyApproved || !allAlreadyApproved) {
          throw new PurchaseCommandError(
              "amendment-not-ready", 409, "The amendment is not ready to apply.",
          );
        }
      } else if (alreadyApproved) {
        throw new PurchaseCommandError(
            "duplicate-amendment-approval", 409, "This actor already approved the amendment.",
        );
      }
      if (payload.decision === "reject") {
        const event = eventData(
            "purchase_amendment_rejected",
            "رُفض تعديل فاتورة المشتريات ولم تتغير الفاتورة.",
            actor,
            timestamp,
        );
        await closeOpenTasks(transaction, firestore, {
          entityId: invoiceId,
          recipientIds: amendment.required_approvers.map((entry) => entry.uid),
          notificationTypes: ["purchase_amendment_requested"],
          timestamp,
          resolution: "cancelled",
        });
        transaction.update(amendmentRef, {
          status: "rejected",
          rejection_by: actor.uid,
          rejection_by_name: actor.name,
          rejection_by_role: actor.role,
          rejection_reason: payload.reason,
          rejected_at: timestamp,
          updated_at: timestamp,
        });
        transaction.update(invoiceRef, {
          open_amendment_id: "",
          open_amendment_status: "rejected",
          last_updated: timestamp,
          history: historyWithEvent(invoice, event),
        });
        writeEvent(transaction, firestore, {
          invoice, event, revision: invoice.revision, suffix: amendmentId,
        });
        return {
          statusCode: 200,
          responseData: amendmentResponse(invoice, amendmentId, "rejected"),
        };
      }
      const approvals = payload.decision === "apply" ?
        amendment.approvals : [...amendment.approvals, publicActor(actor)];
      const allApproved = amendment.required_approvers.every((entry) =>
        approvals.some((approval) => approval.uid === entry.uid));
      if (!allApproved) {
        const event = eventData(
            "purchase_amendment_approved",
            "اعتمد أحد المشاركين تعديل فاتورة المشتريات.",
            actor,
            timestamp,
        );
        await closeOpenTasks(transaction, firestore, {
          entityId: invoiceId,
          recipientIds: [actor.uid],
          notificationTypes: ["purchase_amendment_requested"],
          timestamp,
        });
        transaction.update(amendmentRef, {approvals, updated_at: timestamp});
        transaction.update(invoiceRef, {
          last_updated: timestamp,
          history: historyWithEvent(invoice, event),
        });
        writeEvent(transaction, firestore, {
          invoice, event, revision: invoice.revision, suffix: `${amendmentId}-${actor.uid}`,
        });
        return {
          statusCode: 200,
          responseData: amendmentResponse(invoice, amendmentId, "pending", {
            ...amendment,
            approvals,
          }),
        };
      }
      const publicChanges = amendment.changes;
      const invoiceItems = await readItems(transaction, invoiceRef, invoice);
      const amendmentItems = await readAmendmentItems(
          transaction, amendmentRef, amendment, invoice,
      );
      const amendmentItemsById = new Map(
          amendmentItems.map((item) => [item.item_id, item]),
      );
      const nextRevision = invoice.revision + 1;
      const removedItemIds = new Set(amendmentItems
          .filter((item) => item.operation === "remove")
          .map((item) => item.item_id));
      const updatedItems = invoiceItems.filter((item) => !removedItemIds.has(item.item_id)).map((item) => {
        const amendmentItem = amendmentItemsById.get(item.item_id);
        return amendmentItem && amendmentItem.operation === "update" ?
          itemWithApprovedAmendment(item, amendmentItem, nextRevision) : item;
      });
      const addedItems = amendmentItems
          .filter((item) => item.operation === "add")
          .map((item) => itemAddedByApprovedAmendment(invoice, item, nextRevision));
      const nextItems = [...updatedItems, ...addedItems].map((item, index) => ({
        ...item,
        invoice_revision: nextRevision,
        line_number: index + 1,
      }));
      if (nextItems.length < 1 || nextItems.length > 50) {
        throw new PurchaseCommandError("item-amendment-invalid", 409, "An invoice must retain between 1 and 50 items.");
      }
      const nextItemDigest = purchaseItemDigest(nextItems);
      const oldKeyId = supplierUniqueKey(invoice);
      const proposedSupplier = {
        supplier_name: publicChanges.supplier_name?.after ?? invoice.supplier_name,
        supplier_invoice_number:
          publicChanges.supplier_invoice_number?.after ?? invoice.supplier_invoice_number,
      };
      const newKeyId = supplierUniqueKey(proposedSupplier);
      const oldKeyRef = oldKeyId ?
        firestore.collection(COLLECTIONS.supplierKeys).doc(oldKeyId) : null;
      const newKeyRef = newKeyId ?
        firestore.collection(COLLECTIONS.supplierKeys).doc(newKeyId) : null;
      const nextCurrency = publicChanges.currency?.after ?? invoice.currency;
      const currencyChanged = nextCurrency !== invoice.currency;
      const needsPriceUpdate =
        amendment.includes_protected_price_changes || amendmentItems.length > 0 || currencyChanged;
      const priceRef = firestore.collection(COLLECTIONS.prices).doc(invoiceId);
      const [oldKeySnapshot, newKeySnapshot, amendmentPriceSnapshot, priceSnapshot] = await Promise.all([
        oldKeyRef ? transaction.get(oldKeyRef) : Promise.resolve(null),
        newKeyRef ? transaction.get(newKeyRef) : Promise.resolve(null),
        amendment.includes_protected_price_changes ?
          transaction.get(amendmentPriceRef) : Promise.resolve(null),
        // Every amendment advances the invoice revision. Read and advance the
        // protected snapshot even for header-only edits, otherwise the next
        // receipt/pricing action sees a stale price revision and fails.
        transaction.get(priceRef),
      ]);
      if (newKeySnapshot?.exists && newKeySnapshot.data()?.invoice_id !== invoiceId) {
        throw new PurchaseCommandError(
            "duplicate-supplier-invoice", 409, "A matching supplier invoice already exists.",
        );
      }
      const event = eventData(
          "purchase_amendment_applied",
          "اكتملت الاعتمادات وطُبق تعديل فاتورة المشتريات.",
          actor,
          timestamp,
      );
      const invoiceUpdate = {
        revision: nextRevision,
        last_updated: timestamp,
        history: historyWithEvent(invoice, event),
        open_amendment_id: "",
        open_amendment_status: "applied",
        item_count: nextItems.length,
        item_digest: nextItemDigest,
      };
      Object.entries(publicChanges).forEach(([field, change]) => {
        invoiceUpdate[field] = change.after;
      });
      const price = priceSnapshot.data();
      if (!priceSnapshot.exists || !hasOnlyKeys(price, PROTECTED_PRICE_KEYS) ||
          price.locked !== false || price.invoice_revision !== invoice.revision ||
          price.item_digest !== invoice.item_digest || price.currency !== invoice.currency ||
          !["initial", "provisional", "confirmed"].includes(price.pricing_state)) {
        throw new PurchaseCommandError(
            "price-snapshot-invalid", 409, "The protected price draft is invalid.",
        );
      }
      const amendmentSaleItems = amendmentPriceSnapshot?.data()?.sale_price_items || [];
      if (!Array.isArray(amendmentSaleItems)) {
        throw new PurchaseCommandError("amendment-price-invalid", 409, "The selling price changes are invalid.");
      }
      const oldItemsBySaleId = new Map(invoiceItems.map((item) => [item.item_id, item]));
      const nextItemsBySaleId = new Map(nextItems.map((item) => [item.item_id, item]));
      const saleById = new Map();
      if (!currencyChanged) {
        for (const entry of Array.isArray(price.sale_prices) ? price.sale_prices : []) {
          const oldItem = oldItemsBySaleId.get(entry.item_id);
          const nextItem = nextItemsBySaleId.get(entry.item_id);
          if (oldItem && nextItem && oldItem.canonical_product_id === nextItem.canonical_product_id &&
              oldItem.canonical_unit_id === nextItem.canonical_unit_id &&
              oldItem.original_unit_text === nextItem.original_unit_text) saleById.set(entry.item_id, entry.unit_price);
        }
      }
      const changedSaleIds = new Set();
      for (const entry of amendmentSaleItems) {
        if (!nextItemsBySaleId.has(entry.item_id) || changedSaleIds.has(entry.item_id) ||
            (entry.new_unit_price !== null && (typeof entry.new_unit_price !== "number" ||
              !Number.isFinite(entry.new_unit_price) || entry.new_unit_price < 0))) {
          throw new PurchaseCommandError("amendment-price-invalid", 409, "The selling price changes are invalid.");
        }
        changedSaleIds.add(entry.item_id);
        if (entry.new_unit_price === null) saleById.delete(entry.item_id);
        else saleById.set(entry.item_id, entry.new_unit_price);
      }
      const nextSalePrices = [...saleById].map(([item_id, unit_price]) => ({item_id, unit_price}));
      await closeOpenTasks(transaction, firestore, {
        entityId: invoiceId,
        recipientIds: amendment.required_approvers.map((entry) => entry.uid),
        notificationTypes: ["purchase_amendment_requested"],
        timestamp,
      });
      if (currencyChanged) {
        // A numeric price cannot be copied into another currency. Values
        // explicitly entered in the amendment are values in the *new*
        // currency, so retain them as a provisional draft; anything omitted
        // must still be entered and confirmed by an authorized user.
        const amendmentPrice = amendmentPriceSnapshot?.data();
        if (amendment.includes_protected_price_changes &&
            (!amendmentPrice || amendmentPrice.currency !== nextCurrency ||
              !Array.isArray(amendmentPrice.price_items))) {
          throw new PurchaseCommandError(
              "amendment-price-invalid", 409, "The protected amendment data is invalid.");
        }
        const nextIds = new Set(nextItems.map((item) => item.item_id));
        const replacement = new Map((amendmentPrice?.price_items || []).map((entry) =>
          [entry.item_id, entry.new_unit_price]));
        if (replacement.size !== (amendmentPrice?.price_items || []).length ||
            [...replacement.keys()].some((id) => !nextIds.has(id)) ||
            [...replacement.values()].some((value) =>
              typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
          throw new PurchaseCommandError(
              "amendment-price-invalid", 409, "The protected amendment data is invalid.");
        }
        const provisionalItems = nextItems.filter((item) => replacement.has(item.item_id))
            .map((item) => ({item_id: item.item_id, unit_price: replacement.get(item.item_id)}));
        transaction.set(priceRef, compact({
          id: price.id,
          invoice_id: invoiceId,
          invoice_revision: nextRevision,
          pricing_revision: 0,
          pricing_state: "provisional",
          ...(price.pricing_mode ? {pricing_mode: price.pricing_mode} : {}),
          item_count: nextItems.length,
          item_digest: nextItemDigest,
          currency: nextCurrency,
          provisional_items: provisionalItems,
          sale_prices: nextSalePrices,
          locked: false,
        }));
      } else if (needsPriceUpdate) {
        const amendmentPrice = amendmentPriceSnapshot?.data();
        if (amendment.includes_protected_price_changes &&
            (!amendmentPrice || amendmentPrice.invoice_id !== invoiceId ||
              amendmentPrice.invoice_revision !== invoice.revision ||
              !Array.isArray(amendmentPrice.price_items))) {
          throw new PurchaseCommandError(
              "amendment-price-invalid", 409, "The protected amendment data is invalid.",
          );
        }
        const confirmedPrice = price?.pricing_state === "confirmed";
        if (confirmedPrice) assertProtectedPrice(invoice, invoiceItems, price);
        const validItemIds = new Set(nextItems.map((item) => item.item_id));
        const amendmentPriceItems = amendment.includes_protected_price_changes ?
          amendmentPrice.price_items : [];
        const replacement = new Map(amendmentPriceItems.map((entry) =>
          [entry.item_id, entry.new_unit_price]));
        if (replacement.size !== amendmentPriceItems.length ||
            [...replacement.keys()].some((id) => !validItemIds.has(id)) ||
            [...replacement.values()].some((value) =>
              typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
          throw new PurchaseCommandError(
              "amendment-price-invalid", 409, "The protected amendment data is invalid.",
          );
        }
        const pricesByItemId = new Map(
            (Array.isArray(price.provisional_items) ? price.provisional_items : [])
                .filter((entry) => entry && typeof entry.item_id === "string" &&
                    typeof entry.unit_price === "number")
                .map((entry) => [entry.item_id, entry.unit_price]),
        );
        // A changed product or unit cannot inherit a speculative price from
        // its predecessor. An authorized requester may supply a fresh price;
        // otherwise the normal protected-pricing stage collects it again.
        amendmentItems.forEach((item) => pricesByItemId.delete(item.item_id));
        replacement.forEach((value, id) => pricesByItemId.set(id, value));
        const provisionalItems = nextItems
            .filter((item) => pricesByItemId.has(item.item_id))
            .map((item) => ({item_id: item.item_id, unit_price: pricesByItemId.get(item.item_id)}));
        if (confirmedPrice) {
          const confirmedByItemId = new Map(price.items.map((entry) => [
            entry.item_id, entry.unit_price,
          ]));
          const missingAddedPrice = amendmentItems.some((item) =>
            item.operation === "add" && !replacement.has(item.item_id));
          if (missingAddedPrice) {
            transaction.update(priceRef, {
              invoice_revision: nextRevision,
              item_count: nextItems.length,
              item_digest: nextItemDigest,
              provisional_items: provisionalItems,
              pricing_state: "provisional",
              sale_prices: nextSalePrices,
              items: [],
              invoice_total: 0,
            });
          } else {
          const finalInputs = nextItems.map((item) => {
            const unitPrice = replacement.has(item.item_id) ?
              replacement.get(item.item_id) : confirmedByItemId.get(item.item_id);
            if (typeof unitPrice !== "number" || !Number.isFinite(unitPrice) || unitPrice < 0) {
              throw new PurchaseCommandError(
                  "amendment-price-invalid", 409, "A confirmed protected price is invalid.",
              );
            }
            return {item_id: item.item_id, unit_price: unitPrice};
          });
          const confirmedItems = finalPriceItems(nextItems, finalInputs);
          const invoiceTotal = confirmedItems.reduce((total, item) => total + item.line_total, 0);
          if (!Number.isFinite(invoiceTotal)) {
            throw new PurchaseCommandError(
                "amendment-price-invalid", 409, "A confirmed invoice total is invalid.",
            );
          }
          const nextPrice = {
            ...price,
            invoice_revision: nextRevision,
            item_digest: nextItemDigest,
            provisional_items: finalInputs,
            items: confirmedItems,
            invoice_total: invoiceTotal,
            pricing_state: "confirmed",
            sale_prices: nextSalePrices,
          };
          assertProtectedPrice(
              {...invoice, revision: nextRevision, item_digest: nextItemDigest},
              nextItems,
              nextPrice,
          );
          transaction.update(priceRef, {
            invoice_revision: nextRevision,
            item_count: nextItems.length,
            item_digest: nextItemDigest,
            provisional_items: finalInputs,
            items: confirmedItems,
            invoice_total: invoiceTotal,
            pricing_state: "confirmed",
            sale_prices: nextSalePrices,
          });
          }
        } else {
          transaction.update(priceRef, {
            invoice_revision: nextRevision,
            item_count: nextItems.length,
            item_digest: nextItemDigest,
            provisional_items: provisionalItems,
            pricing_state: provisionalItems.length === nextItems.length ? "initial" : "provisional",
            sale_prices: nextSalePrices,
          });
        }
      } else {
        transaction.update(priceRef, {
          invoice_revision: nextRevision,
          item_digest: nextItemDigest,
        });
      }
      const nextInvoiceForItems = {
        ...invoice,
        revision: nextRevision,
        item_count: nextItems.length,
        item_digest: nextItemDigest,
      };
      nextItems.forEach((nextItem) => {
        assertPublicItem(nextInvoiceForItems, nextItem, nextItem.item_id);
        transaction.set(itemsCollection(invoiceRef).doc(nextItem.item_id), nextItem);
      });
      removedItemIds.forEach((itemId) => transaction.delete(itemsCollection(invoiceRef).doc(itemId)));
      transaction.update(invoiceRef, invoiceUpdate);
      transaction.update(amendmentRef, {
        status: "applied",
        approvals,
        applied_at: timestamp,
        applied_by: actor.uid,
        applied_by_name: actor.name,
        applied_by_role: actor.role,
        applied_invoice_revision: nextRevision,
        updated_at: timestamp,
      });
      if (oldKeyRef && oldKeyId !== newKeyId && oldKeySnapshot?.data()?.invoice_id === invoiceId) {
        transaction.delete(oldKeyRef);
      }
      if (newKeyRef && oldKeyId !== newKeyId) {
        transaction.set(newKeyRef, {
          id: newKeyId,
          invoice_id: invoiceId,
          supplier_name_normalized: normalizeCatalogText(proposedSupplier.supplier_name),
          supplier_invoice_number_normalized:
            normalizeCatalogText(proposedSupplier.supplier_invoice_number),
          created_at: timestamp,
        });
      }
      writeEvent(transaction, firestore, {
        invoice, event, revision: nextRevision, suffix: amendmentId,
      });
      return {
        statusCode: 200,
        responseData: {
          ...responseFor(invoiceId, invoice.status, nextRevision, invoice.purchase_number),
          amendment_id: amendmentId,
          amendment_status: "applied",
        },
      };
    },
  });
}

function assertProtectedPrice(invoice, items, price) {
  if (!price || !hasOnlyKeys(price, PROTECTED_PRICE_KEYS) || price.locked !== false ||
      price.id !== invoice.id || price.invoice_id !== invoice.id ||
      price.invoice_revision !== invoice.revision || price.pricing_revision !== 1 ||
      price.pricing_state !== "confirmed" || price.item_count !== invoice.item_count ||
      price.item_digest !== invoice.item_digest || price.currency !== invoice.currency ||
      !["collector", "accountant"].includes(price.confirmed_by_role) || !Array.isArray(price.items) ||
      price.items.length !== items.length || typeof price.invoice_total !== "number" ||
      !Number.isFinite(price.invoice_total) || price.invoice_total < 0) {
    throw new PurchaseCommandError("price-snapshot-invalid", 409, "The protected prices are invalid.");
  }
  const publicById = new Map(items.map((item) => [item.item_id, item]));
  const ids = new Set();
  let total = 0;
  for (const protectedItem of price.items) {
    const item = publicById.get(protectedItem?.item_id);
    if (!item || ids.has(protectedItem.item_id) ||
        protectedItem.receiving_brand_id !== invoice.receiving_brand_id ||
        protectedItem.source_type !== item.source_type ||
        protectedItem.original_material_name !== item.original_material_name ||
        protectedItem.original_unit_text !== item.original_unit_text ||
        protectedItem.ordered_quantity !== item.ordered_quantity ||
        protectedItem.received_quantity !== item.received_quantity ||
        protectedItem.canonical_product_id !== item.canonical_product_id ||
        protectedItem.canonical_unit_id !== item.canonical_unit_id ||
        typeof protectedItem.unit_price !== "number" || protectedItem.unit_price < 0 ||
        typeof protectedItem.line_total !== "number" || protectedItem.line_total < 0 ||
        !approximatelyEqual(
            protectedItem.line_total,
            protectedItem.unit_price * protectedItem.received_quantity,
        )) {
      throw new PurchaseCommandError("price-snapshot-mismatch", 409, "Protected prices do not match.");
    }
    ids.add(protectedItem.item_id);
    total += protectedItem.line_total;
  }
  if (!approximatelyEqual(total, price.invoice_total)) {
    throw new PurchaseCommandError("price-snapshot-mismatch", 409, "The protected total is invalid.");
  }
}

async function postToAccounting({firestore, actorUid, invoiceId, payload, idempotencyKey, timestamp}) {
  const invoiceRef = firestore.collection(COLLECTIONS.invoices).doc(invoiceId);
  const priceRef = firestore.collection(COLLECTIONS.prices).doc(invoiceId);
  const requestHash = canonicalRequestHash({invoice_id: invoiceId, ...payload});
  return runIdempotent({
    firestore,
    command: "post_purchase_accounting",
    actorUid,
    expectedRole: "accountant",
    idempotencyKey,
    requestHash,
    timestamp,
    execute: async (transaction, actor) => {
      const [invoiceSnapshot, priceSnapshot] = await Promise.all([
        transaction.get(invoiceRef), transaction.get(priceRef),
      ]);
      const invoice = requireInvoice(invoiceSnapshot, invoiceId);
      requireNoPendingAmendment(invoice);
      requireState(invoice, STATUS.pendingAccountingEntry, payload.expected_revision);
      const items = await readItems(transaction, invoiceRef, invoice);
      const price = priceSnapshot.data();
      assertProtectedPrice(invoice, items, price);
      const tasksSnapshot = await transaction.get(
          firestore.collection(COLLECTIONS.reviewTasks).where("invoice_id", "==", invoiceId),
      );
      const unresolved = tasksSnapshot.docs.filter((doc) => ![
        REVIEW_STATUS.linked, REVIEW_STATUS.created, REVIEW_STATUS.synchronized,
      ].includes(doc.data()?.status));
      if (unresolved.length > 0 && !payload.override_unresolved_materials) {
        throw new PurchaseCommandError(
            "unresolved-materials", 409, "Product review tasks must be resolved before posting.",
        );
      }

      const branchSnapshot = await transaction.get(
          firestore.collection(COLLECTIONS.branches).doc(invoice.receiving_branch_id),
      );
      const managers = await activeBranchManagers(
          transaction, firestore, invoice.receiving_branch_id, branchSnapshot.data(),
      );
      const collectors = await activeUsersByRole(transaction, firestore, "collector");
      const revision = invoice.revision + 1;
      const override = unresolved.length > 0 ? {
        used: true,
        reason: payload.override_reason,
        unresolved_task_ids: unresolved.map((doc) => doc.id).sort(),
        approved_by: actor.uid,
        approved_by_name: actor.name,
        approved_at: timestamp,
      } : undefined;
      await closeOpenTasks(transaction, firestore, {
        entityId: invoiceId,
        recipientIds: [actor.uid],
        notificationTypes: [
          "purchase_receipt_sent_to_accounting",
          "purchase_prices_confirmed",
        ],
        timestamp,
      });
      transaction.update(priceRef, compact({
        locked: true,
        locked_by: actor.uid,
        locked_by_name: actor.name,
        locked_at: timestamp,
        locked_invoice_revision: revision,
        accounting_reference: payload.accounting_reference,
        accountant_notes: payload.accountant_notes,
        posting_override: override,
      }));
      const event = eventData(
          unresolved.length > 0 ? "purchase_posted_with_review_override" : "purchase_posted",
          unresolved.length > 0 ?
            "تم ترحيل فاتورة المشتريات باستثناء محاسبي مدقق مع بقاء مواد في قائمة المراجعة." :
            "تم ترحيل فاتورة المشتريات إلى النظام المحاسبي.",
          actor,
          timestamp,
      );
      transaction.update(invoiceRef, compact({
        status: STATUS.postedToAccounting,
        revision,
        posted_by: actor.uid,
        posted_by_name: actor.name,
        posted_at: timestamp,
        posted_with_unresolved_override: unresolved.length > 0 ? true : undefined,
        last_updated: timestamp,
        history: historyWithEvent(invoice, event),
      }));
      writeEvent(transaction, firestore, {invoice, event, revision});
      writeNotifications(transaction, firestore, {
        recipients: [...managers, ...collectors],
        invoice,
        type: unresolved.length > 0 ?
          "purchase_accounting_posted_with_override" : "purchase_accounting_posted",
        title: "تم ترحيل فاتورة المشتريات",
        message: `تم ترحيل فاتورة المشتريات ${invoice.purchase_number}.`,
        revision,
        timestamp,
        excludeUid: actor.uid,
      });
      return {
        statusCode: 200,
        responseData: responseFor(invoiceId, STATUS.postedToAccounting, revision),
      };
    },
  });
}

function createAuthentication({admin}) {
  const auth = admin.auth();
  return async (request, response, next) => {
    try {
      const token = bearerToken(request);
      if (!token) {
        throw new PurchaseCommandError("unauthenticated", 401, "Authentication is required.");
      }
      let decoded;
      try {
        decoded = await auth.verifyIdToken(token, true);
      } catch (_) {
        throw new PurchaseCommandError("unauthenticated", 401, "Authentication is required.");
      }
      // Every command performs the authoritative operational-profile check in
      // its Firestore transaction.  Avoid a duplicate profile document read
      // here while retaining the token verification boundary.
      request.purchaseAuth = {uid: decoded.uid};
      next();
    } catch (error) {
      const details = publicError(error);
      response.status(details.status).json(details.body);
    }
  };
}

function commandRoute({
  firestore, admin, now, randomUUID, validator, execute, taskRoute = false,
  amendmentRoute = false, productRoute = false,
}) {
  return async (request, response) => {
    try {
      const idempotencyKey = validateIdempotencyKey(request.get("idempotency-key"));
      const payload = validator(request.body);
      const invoiceId = request.params.invoiceId === undefined ? undefined :
        documentId(request.params.invoiceId, "invoice_id");
      const taskId = request.params.taskId === undefined ? undefined :
        documentId(request.params.taskId, "task_id");
      const amendmentId = request.params.amendmentId === undefined ? undefined :
        documentId(request.params.amendmentId, "amendment_id");
      const productId = request.params.productId === undefined ? undefined :
        documentId(request.params.productId, "product_id");
      const result = await execute({
        firestore,
        actorUid: request.purchaseAuth.uid,
        ...(invoiceId ? {invoiceId} : {}),
        ...(taskRoute && taskId ? {taskId} : {}),
        ...(amendmentRoute && amendmentId ? {amendmentId} : {}),
        ...(productRoute && productId ? {productId} : {}),
        payload,
        idempotencyKey,
        timestamp: timestampFor(admin, now),
        randomUUID,
      });
      response.status(result.replay ? 200 : result.statusCode).json({
        ...result.responseData,
        ...(result.replay ? {idempotent_replay: true} : {}),
      });
    } catch (error) {
      const details = publicError(error);
      response.status(details.status).json(details.body);
    }
  };
}

function readRoute(execute) {
  return async (request, response) => {
    try {
      response.status(200).json(await execute(request));
    } catch (error) {
      const details = publicError(error);
      response.status(details.status).json(details.body);
    }
  };
}

function createPurchaseInvoiceCommandRouter({
  admin, firestore, now = () => new Date(), randomUUID = crypto.randomUUID,
}) {
  if (!admin || !firestore) throw new Error("Firebase Admin and Firestore are required.");
  const router = express.Router();
  router.use(createAuthentication({admin}));
  router.get("/purchase-invoices/amendments/pending", readRoute(async (request) => ({
    amendments: await listMyPendingPurchaseAmendments({
      firestore,
      actorUid: request.purchaseAuth.uid,
    }),
  })));
  router.get("/purchase-invoices/:invoiceId/amendments/:amendmentId", readRoute(async (request) => {
    const invoiceId = documentId(request.params.invoiceId, "invoice_id");
    const amendmentId = documentId(request.params.amendmentId, "amendment_id");
    return {
      amendment: await readPurchaseAmendmentView({
        firestore,
        actorUid: request.purchaseAuth.uid,
        invoiceId,
        amendmentId,
      }),
    };
  }));
  router.get("/purchase-invoices/:invoiceId", readRoute(async (request) => ({
    ...await readPurchaseInvoiceView({
      firestore,
      actorUid: request.purchaseAuth.uid,
      invoiceId: documentId(request.params.invoiceId, "invoice_id"),
    }),
  })));
  router.post("/purchase-invoices", commandRoute({
    firestore, admin, now, randomUUID, validator: validateCreatePayload,
    execute: createPurchaseInvoice,
  }));
  router.post("/purchase-invoices/:invoiceId/confirm-receipt", commandRoute({
    firestore, admin, now, randomUUID, validator: validateReceiptPayload,
    execute: confirmReceipt,
  }));
  router.post("/purchase-invoices/:invoiceId/confirm-prices", commandRoute({
    firestore, admin, now, randomUUID, validator: validatePricingPayload,
    execute: confirmPrices,
  }));
  router.post("/purchase-invoices/:invoiceId/post-accounting", commandRoute({
    firestore, admin, now, randomUUID, validator: validatePostingPayload,
    execute: postToAccounting,
  }));
  router.post("/purchase-invoices/:invoiceId/amendments", commandRoute({
    firestore, admin, now, randomUUID, validator: validateAmendmentCreatePayload,
    execute: createPurchaseAmendment,
  }));
  router.post("/purchase-invoices/:invoiceId/amendments/:amendmentId/decision", commandRoute({
    firestore, admin, now, randomUUID, validator: validateAmendmentDecisionPayload,
    execute: decidePurchaseAmendment, amendmentRoute: true,
  }));
  router.post("/product-prices", commandRoute({
    firestore, admin, now, randomUUID, validator: validateCatalogPricePayload,
    execute: updateCatalogPrice,
  }));
  router.post("/catalog-products", commandRoute({
    firestore, admin, now, randomUUID,
    validator: (payload) => validateCatalogProductPayload(payload, {mode: "create"}),
    execute: createCatalogProduct,
  }));
  router.post("/catalog-products/:productId", commandRoute({
    firestore, admin, now, randomUUID,
    validator: (payload) => validateCatalogProductPayload(payload, {mode: "update"}),
    execute: updateCatalogProduct, productRoute: true,
  }));
  router.post("/catalog-products/:productId/archive", commandRoute({
    firestore, admin, now, randomUUID, validator: validateCatalogLifecyclePayload,
    execute: (arguments_) => changeCatalogProductLifecycle({...arguments_, active: false}),
    productRoute: true,
  }));
  router.post("/catalog-products/:productId/reactivate", commandRoute({
    firestore, admin, now, randomUUID, validator: validateCatalogLifecyclePayload,
    execute: (arguments_) => changeCatalogProductLifecycle({...arguments_, active: true}),
    productRoute: true,
  }));
  router.post("/product-review-tasks/:taskId/decide", commandRoute({
    firestore, admin, now, randomUUID, validator: validateReviewPayload,
    execute: reviewProductTask, taskRoute: true,
  }));
  router.post("/product-accounting-branches/:productId/sync", commandRoute({
    firestore, admin, now, randomUUID, validator: validateBranchAccountingSyncPayload,
    execute: syncProductBranchAccounting, productRoute: true,
  }));
  return router;
}

module.exports = {
  COLLECTIONS,
  PURCHASE_JSON_LIMIT,
  REVIEW_STATUS,
  STATUS,
  assertProtectedPrice,
  createPurchaseInvoice,
  createPurchaseInvoiceCommandRouter,
  confirmPrices,
  confirmReceipt,
  createPurchaseAmendment,
  decidePurchaseAmendment,
  finalPriceItems,
  isOperationalProfile,
  listMyPendingPurchaseAmendments,
  postToAccounting,
  readPurchaseInvoiceView,
  readPurchaseAmendmentView,
  reviewProductTask,
  syncProductBranchAccounting,
  updateCatalogPrice,
  validateCatalogProductPayload,
  validateCatalogUnits,
  createCatalogProduct,
  updateCatalogProduct,
  changeCatalogProductLifecycle,
};
