import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/material.dart';
import 'package:intl/intl.dart' hide TextDirection;
import 'package:store_collection_app/models/enums.dart';
import 'package:store_collection_app/models/product_price_model.dart';
import 'package:store_collection_app/models/purchase_invoice_model.dart';
import 'package:store_collection_app/models/purchase_invoice_price_model.dart';
import 'package:store_collection_app/services/product_price_service.dart';
import 'package:store_collection_app/services/product_catalog_service.dart';
import 'package:store_collection_app/services/purchase_invoice_api_service.dart';
import 'package:store_collection_app/services/purchase_invoice_pdf_service.dart';
import 'package:store_collection_app/services/purchase_invoice_service.dart';
import 'package:store_collection_app/screens/purchase_invoices/purchase_catalog_picker.dart';
import 'package:store_collection_app/theme/app_theme.dart';
import 'package:store_collection_app/widgets/pdf_print_format_picker.dart';

/// Keeps a failed Firestore read distinct from an actual missing Purchase
/// document. In particular, a protected-price denial must never turn the
/// public invoice into a false "not found" result.
String purchaseInvoiceDetailLoadErrorText(
  Object error, {
  String fallback = 'تعذر تحميل تفاصيل فاتورة المشتريات.',
  String missing = 'فاتورة المشتريات غير موجودة.',
}) {
  if (error is FirebaseException) {
    return switch (error.code) {
      'permission-denied' => 'لا تملك صلاحية عرض فاتورة المشتريات هذه.',
      'not-found' => missing,
      'unavailable' ||
      'deadline-exceeded' => 'تعذر الاتصال بالخدمة. حاول لاحقًا.',
      _ => fallback,
    };
  }
  if (error is StateError) return missing;
  return fallback;
}

class PurchaseInvoiceDetailsScreen extends StatefulWidget {
  final String invoiceId;
  final UserRole role;
  final String? branchId;
  final PurchaseInvoiceRead? fixtureInvoice;
  final PurchaseInvoicePriceSnapshot? fixturePrices;

  const PurchaseInvoiceDetailsScreen({
    super.key,
    required this.invoiceId,
    required this.role,
    this.branchId,
    this.fixtureInvoice,
    this.fixturePrices,
  });

  @override
  State<PurchaseInvoiceDetailsScreen> createState() =>
      _PurchaseInvoiceDetailsScreenState();
}

class _PurchaseAmendmentItemDraft {
  final PurchaseInvoiceItem original;
  final TextEditingController quantity;
  final TextEditingController notes;
  CatalogSelection? selection;
  bool remove = false;

  _PurchaseAmendmentItemDraft(this.original)
    : quantity = TextEditingController(
        text:
            original.orderedQuantity == original.orderedQuantity.roundToDouble()
            ? original.orderedQuantity.toInt().toString()
            : original.orderedQuantity.toString(),
      ),
      notes = TextEditingController(text: original.lineNotes);

  String get displayName => selection?.product.name ?? original.displayName;
  String get displayUnit =>
      selection?.unit.displayValue ?? original.displayUnit;

  PurchaseAmendmentItemChangeInput? toInput() {
    if (remove) {
      return PurchaseAmendmentItemChangeInput(
        itemId: original.id,
        operation: 'remove',
      );
    }
    final nextQuantity = double.tryParse(quantity.text.trim());
    if (nextQuantity == null || !nextQuantity.isFinite || nextQuantity <= 0) {
      throw const FormatException();
    }
    final nextNotes = notes.text.trim();
    final selected = selection;
    final productChanged =
        selected != null && selected.product.id != original.canonicalProductId;
    final unitChanged =
        selected != null && selected.unit.id != original.canonicalUnitId;
    final quantityChanged = nextQuantity != original.orderedQuantity;
    final notesChanged = nextNotes != original.lineNotes;
    if (!productChanged && !unitChanged && !quantityChanged && !notesChanged) {
      return null;
    }
    return PurchaseAmendmentItemChangeInput(
      itemId: original.id,
      productId: selected?.product.id,
      unitId: selected?.unit.id,
      orderedQuantity: quantityChanged ? nextQuantity : null,
      lineNotes: notesChanged ? nextNotes : null,
    );
  }

  void dispose() {
    quantity.dispose();
    notes.dispose();
  }
}

class _PurchaseAmendmentAddedDraft {
  final CatalogSelection selection;
  final TextEditingController quantity = TextEditingController(text: '1');
  final TextEditingController notes = TextEditingController();
  final TextEditingController salePrice = TextEditingController();

  _PurchaseAmendmentAddedDraft(this.selection);

  PurchaseAmendmentItemChangeInput toInput() {
    final value = double.tryParse(quantity.text.trim());
    final saleText = salePrice.text.trim();
    final sale = saleText.isEmpty ? null : double.tryParse(saleText);
    if (value == null || !value.isFinite || value <= 0) {
      throw const FormatException();
    }
    if (saleText.isNotEmpty && (sale == null || !sale.isFinite || sale < 0)) {
      throw const FormatException();
    }
    return PurchaseAmendmentItemChangeInput(
      operation: 'add',
      productId: selection.product.id,
      unitId: selection.unit.id,
      orderedQuantity: value,
      lineNotes: notes.text.trim().isEmpty ? null : notes.text.trim(),
      saleUnitPrice: sale,
    );
  }

  void dispose() {
    quantity.dispose();
    notes.dispose();
    salePrice.dispose();
  }
}

class _PurchaseEventPresentation {
  final IconData icon;
  final Color color;

  const _PurchaseEventPresentation({required this.icon, required this.color});
}

class _PurchaseInvoiceDetailsScreenState
    extends State<PurchaseInvoiceDetailsScreen> {
  late final PurchaseInvoiceService _service = PurchaseInvoiceService();
  late final PurchaseInvoiceApiService _api = PurchaseInvoiceApiService();
  late final ProductCatalogService _catalog = ProductCatalogService();
  late final Stream<PurchaseInvoiceRead?> _headerStream = _service.watchInvoice(
    widget.invoiceId,
  );
  late final Stream<PurchaseInvoicePriceSnapshot?> _priceStream = _service
      .watchProtectedPrices(widget.invoiceId);
  String? _loadedInvoiceKey;
  Future<PurchaseInvoiceRead>? _invoiceFuture;
  bool _submitting = false;
  int _refreshGeneration = 0;

  Future<PurchaseInvoiceRead> _itemsFor(PurchaseInvoiceRead header) {
    final key =
        '${header.id}-${header.revision}-${header.itemDigest}-$_refreshGeneration';
    if (_loadedInvoiceKey != key || _invoiceFuture == null) {
      _loadedInvoiceKey = key;
      _invoiceFuture = _service.loadInvoiceWithItems(header.documentId);
    }
    return _invoiceFuture!;
  }

  /// Only the receiving branch manager is intentionally shielded from the
  /// financial values. The general manager (collector), accountant and system
  /// administrator must see the same protected price view and invoice total.
  bool get _mayReadPrices => widget.role != UserRole.manager;

  Future<void> _refreshInvoice() async {
    if (widget.fixtureInvoice != null) return;
    // Force a fresh authenticated read as well as allowing the active
    // Firestore stream to update the header. This is important after a command
    // was applied by another role before the local listener received it.
    try {
      await _service.loadInvoiceWithItems(widget.invoiceId);
    } catch (_) {
      // The next rebuild retains the live-stream fallback and its proper UI
      // error message. Pull-to-refresh itself should never crash the page.
    }
    if (mounted) setState(() => _refreshGeneration++);
  }

  String get _currentUid {
    try {
      return FirebaseAuth.instance.currentUser?.uid ?? '';
    } on FirebaseException {
      // Widget previews and tests may render this screen without Firebase.
      return '';
    }
  }

  @override
  Widget build(BuildContext context) {
    if (widget.fixtureInvoice != null) {
      return _page(widget.fixtureInvoice!, widget.fixturePrices);
    }
    return StreamBuilder<PurchaseInvoiceRead?>(
      stream: _headerStream,
      builder: (context, headerSnapshot) {
        final header = headerSnapshot.data;
        if (headerSnapshot.connectionState == ConnectionState.waiting) {
          return const Scaffold(
            body: Center(child: CircularProgressIndicator()),
          );
        }
        if (headerSnapshot.hasError) {
          return Scaffold(
            body: Center(
              child: Text(
                purchaseInvoiceDetailLoadErrorText(headerSnapshot.error!),
              ),
            ),
          );
        }
        if (header == null) {
          return const Scaffold(
            body: Center(child: Text('فاتورة المشتريات غير موجودة.')),
          );
        }
        return FutureBuilder<PurchaseInvoiceRead>(
          key: ValueKey('${header.id}-${header.revision}-${header.itemDigest}'),
          future: _itemsFor(header),
          builder: (context, invoiceSnapshot) {
            if (invoiceSnapshot.hasError) {
              return Scaffold(
                body: Center(
                  child: Text(
                    purchaseInvoiceDetailLoadErrorText(
                      invoiceSnapshot.error!,
                      fallback: 'تعذر تحميل أصناف فاتورة المشتريات.',
                      missing: 'أصناف فاتورة المشتريات غير موجودة.',
                    ),
                  ),
                ),
              );
            }
            final invoice = invoiceSnapshot.data;
            if (invoice == null) {
              return const Scaffold(
                body: Center(child: CircularProgressIndicator()),
              );
            }
            if (!_mayReadPrices) return _page(invoice, null);
            return StreamBuilder<PurchaseInvoicePriceSnapshot?>(
              stream: _priceStream,
              builder: (context, priceSnapshot) =>
                  _page(invoice, priceSnapshot.data),
            );
          },
        );
      },
    );
  }

  Widget _page(
    PurchaseInvoiceRead invoice,
    PurchaseInvoicePriceSnapshot? prices,
  ) {
    final verifiedPrices = _mayReadPrices && prices?.matches(invoice) == true
        ? prices
        : null;
    final verifiedDraft =
        _mayReadPrices && prices?.matchesProvisional(invoice) == true
        ? prices
        : null;
    return Directionality(
      textDirection: TextDirection.rtl,
      child: Scaffold(
        backgroundColor: AppTheme.surfaceColor,
        appBar: AppBar(
          title: Text(invoice.purchaseNumber),
          actions: [
            IconButton(
              key: const Key('purchase-pdf'),
              tooltip: _mayReadPrices
                  ? 'طباعة النسخة المخولة'
                  : 'طباعة نسخة المدير',
              onPressed: () async {
                final format = await showPdfPrintFormatPicker(context);
                if (format == null) return;
                await PurchaseInvoicePdfService.printInvoice(
                  invoice: invoice,
                  audienceRole: widget.role,
                  protectedPrices: prices,
                  format: format,
                );
              },
              icon: const Icon(Icons.picture_as_pdf_rounded),
            ),
          ],
        ),
        bottomNavigationBar: _footerActions(
          invoice,
          verifiedPrices ?? verifiedDraft,
        ),
        body: RefreshIndicator(
          onRefresh: _refreshInvoice,
          child: ListView(
            physics: const AlwaysScrollableScrollPhysics(),
            padding: const EdgeInsets.fromLTRB(16, 18, 16, 142),
            children: [
              _headerCard(invoice),
              const SizedBox(height: 12),
              _sectionTitle(
                icon: Icons.inventory_2_outlined,
                title: 'مواد الفاتورة',
                trailing: '${invoice.items.length} مواد',
              ),
              const SizedBox(height: 8),
              _itemsTable(invoice, verifiedPrices ?? verifiedDraft),
              const SizedBox(height: 8),
              _invoiceSummaryCard(invoice, verifiedPrices),
              _amendmentSection(invoice, verifiedPrices ?? verifiedDraft),
              const SizedBox(height: 16),
              _timeline(invoice),
            ],
          ),
        ),
      ),
    );
  }

  Widget _headerCard(PurchaseInvoiceRead invoice) {
    return Card(
      clipBehavior: Clip.antiAlias,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Container(
              margin: EdgeInsets.zero,
              padding: const EdgeInsets.all(16),
              decoration: BoxDecoration(
                color: invoice.workflowColor.withValues(alpha: 0.07),
                border: Border(
                  bottom: BorderSide(
                    color: invoice.workflowColor.withValues(alpha: 0.18),
                  ),
                ),
              ),
              child: Row(
                children: [
                  Container(
                    padding: const EdgeInsets.all(10),
                    decoration: BoxDecoration(
                      color: invoice.workflowColor.withValues(alpha: 0.14),
                      borderRadius: BorderRadius.circular(14),
                    ),
                    child: Icon(
                      Icons.receipt_long_rounded,
                      color: invoice.workflowColor,
                    ),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        const Text(
                          'فاتورة مشتريات',
                          style: TextStyle(color: AppTheme.textHint),
                        ),
                        const SizedBox(height: 2),
                        Text(
                          invoice.purchaseNumber,
                          style: Theme.of(context).textTheme.titleLarge
                              ?.copyWith(fontWeight: FontWeight.w800),
                        ),
                      ],
                    ),
                  ),
                  _statusPill(invoice),
                ],
              ),
            ),
            const SizedBox(height: 14),
            if (invoice.supplierName.isNotEmpty) ...[
              Text(
                invoice.supplierName,
                style: Theme.of(
                  context,
                ).textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w800),
              ),
              if (invoice.supplierInvoiceNumber.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.only(top: 3),
                  child: Text(
                    'فاتورة المورد: ${invoice.supplierInvoiceNumber}',
                    style: const TextStyle(color: AppTheme.textHint),
                  ),
                ),
              const SizedBox(height: 12),
            ],
            Row(
              children: [
                Expanded(
                  child: _headerFact(
                    icon: Icons.storefront_rounded,
                    label: 'الفرع المستلم',
                    value: invoice.receivingBranchName.isEmpty
                        ? 'غير محدد'
                        : invoice.receivingBranchName,
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: _headerFact(
                    icon: Icons.calendar_month_rounded,
                    label: 'تاريخ المورد',
                    value: invoice.supplierInvoiceDate.isEmpty
                        ? 'غير محدد'
                        : invoice.supplierInvoiceDate,
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: _headerFact(
                    icon: Icons.payments_outlined,
                    label: 'العملة',
                    value: invoice.currency.isEmpty ? '-' : invoice.currency,
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  Widget _invoiceSummaryCard(
    PurchaseInvoiceRead invoice,
    PurchaseInvoicePriceSnapshot? prices,
  ) {
    final hasConfirmedPrices =
        _mayReadPrices && prices?.pricingState == 'confirmed';
    return Card(
      margin: const EdgeInsets.only(top: 8),
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Row(
              children: [
                Icon(Icons.insights_rounded, color: AppTheme.primaryOlive),
                SizedBox(width: 8),
                Text(
                  'ملخص الفاتورة',
                  style: TextStyle(fontWeight: FontWeight.w800),
                ),
              ],
            ),
            const SizedBox(height: 12),
            Row(
              children: [
                Expanded(
                  child: _summaryFact(
                    icon: Icons.inventory_2_outlined,
                    label: 'عدد المواد',
                    value: '${invoice.itemCount} مواد',
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: _summaryFact(
                    icon: Icons.person_pin_circle_outlined,
                    label: 'الإجراء التالي',
                    value: invoice.currentResponsibleParty,
                  ),
                ),
              ],
            ),
            if (hasConfirmedPrices) ...[
              const SizedBox(height: 8),
              _protectedSummary(invoice, prices!),
            ],
            if (invoice.generalManagerNotes.isNotEmpty)
              _summaryNote(
                icon: Icons.admin_panel_settings_outlined,
                label: 'ملاحظات المدير العام',
                text: invoice.generalManagerNotes,
              ),
            if (invoice.receiverNotes.isNotEmpty)
              _summaryNote(
                icon: Icons.local_shipping_outlined,
                label: 'ملاحظات الاستلام',
                text: invoice.receiverNotes,
              ),
            if (invoice.postedWithUnresolvedOverride)
              const Padding(
                padding: EdgeInsets.only(top: 10),
                child: Chip(
                  avatar: Icon(Icons.warning_amber_rounded),
                  label: Text('رُحلت باستثناء مدقق ومواد غير محلولة'),
                ),
              ),
          ],
        ),
      ),
    );
  }

  Widget _itemsTable(
    PurchaseInvoiceRead invoice,
    PurchaseInvoicePriceSnapshot? prices,
  ) {
    final showPrices = _mayReadPrices && prices != null;
    final salePrices = invoice.salePricesAvailable
        ? invoice.salePrices
        : (prices?.salePrices ?? const <String, double>{});
    final showSalePrices = invoice.salePricesAvailable || prices != null;
    final priceCurrency = invoice.currency;
    final itemsWithNotes = invoice.items.where(
      (item) =>
          item.missingQuantity > 0 ||
          item.damagedQuantity > 0 ||
          item.discrepancyNotes.isNotEmpty ||
          item.lineNotes.isNotEmpty,
    );
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              child: ConstrainedBox(
                constraints: BoxConstraints(minWidth: showPrices ? 920 : 750),
                child: Table(
                  defaultVerticalAlignment: TableCellVerticalAlignment.middle,
                  border: TableBorder.all(
                    color: AppTheme.dividerColor,
                    borderRadius: BorderRadius.circular(12),
                  ),
                  columnWidths: {
                    0: const FixedColumnWidth(42),
                    1: const FlexColumnWidth(3.1),
                    2: const FlexColumnWidth(1.25),
                    3: const FlexColumnWidth(1.2),
                    4: const FlexColumnWidth(1.2),
                    5: const FlexColumnWidth(1.5),
                    if (showPrices) 6: const FlexColumnWidth(1.75),
                    if (showSalePrices)
                      (showPrices ? 7 : 6): const FlexColumnWidth(1.4),
                  },
                  children: [
                    TableRow(
                      decoration: const BoxDecoration(
                        color: AppTheme.oliveSurface,
                      ),
                      children: [
                        _tableCell('#', header: true),
                        _tableCell('المادة', header: true),
                        _tableCell('الوحدة', header: true),
                        _tableCell('المطلوب', header: true),
                        _tableCell('المستلم', header: true),
                        _tableCell('الحالة', header: true),
                        if (showPrices)
                          _tableCell('السعر / الإجمالي', header: true),
                        if (showSalePrices)
                          _tableCell('سعر البيع', header: true),
                      ],
                    ),
                    ...invoice.items.map((item) {
                      final protectedItem = prices?.itemById(item.id);
                      final material =
                          item.canonicalProductName.isNotEmpty &&
                              item.isUnmatched
                          ? '${item.displayName}\nالأصل: ${item.originalMaterialName}'
                          : item.displayName;
                      return TableRow(
                        children: [
                          _tableCell('${item.lineNumber}', centered: true),
                          _tableCell(material, bold: true),
                          _tableCell(item.displayUnit),
                          _tableCell(_number(item.orderedQuantity)),
                          _tableCell(
                            item.receivedQuantity == null
                                ? '—'
                                : _number(item.receivedQuantity),
                          ),
                          _tableCell(item.reviewLabel),
                          if (showPrices)
                            _tableCell(
                              protectedItem == null
                                  ? (prices.provisionalPrices[item.id] == null
                                        ? '—'
                                        : '${_number(prices.provisionalPrices[item.id])} $priceCurrency')
                                  : '${_number(protectedItem.unitPrice)}\n${_number(protectedItem.lineTotal)} $priceCurrency',
                              key: Key('protected-price-${item.id}'),
                            ),
                          if (showSalePrices)
                            _tableCell(
                              salePrices[item.id] == null
                                  ? '—'
                                  : '${_number(salePrices[item.id])} $priceCurrency',
                            ),
                        ],
                      );
                    }),
                  ],
                ),
              ),
            ),
            if (itemsWithNotes.isNotEmpty) ...[
              const SizedBox(height: 12),
              const Text(
                'ملاحظات الاستلام',
                style: TextStyle(fontWeight: FontWeight.w800),
              ),
              const SizedBox(height: 6),
              ...itemsWithNotes.map(
                (item) => Padding(
                  padding: const EdgeInsets.only(bottom: 4),
                  child: Text(
                    '${item.lineNumber}. ${item.displayName}: '
                    '${item.missingQuantity > 0 ? 'ناقص ${_number(item.missingQuantity)} ' : ''}'
                    '${item.damagedQuantity > 0 ? 'تالف ${_number(item.damagedQuantity)} ' : ''}'
                    '${item.discrepancyNotes.isNotEmpty ? item.discrepancyNotes : item.lineNotes}',
                    style: TextStyle(
                      color:
                          item.missingQuantity > 0 || item.damagedQuantity > 0
                          ? AppTheme.errorColor
                          : AppTheme.textSecondary,
                      fontSize: 12,
                    ),
                  ),
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }

  Widget _tableCell(
    String value, {
    bool header = false,
    bool bold = false,
    bool centered = false,
    Key? key,
  }) => Padding(
    key: key,
    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 10),
    child: Text(
      value,
      textAlign: centered ? TextAlign.center : TextAlign.right,
      style: TextStyle(
        fontSize: header ? 11 : 12,
        height: 1.35,
        color: header ? AppTheme.primaryOlive : AppTheme.textPrimary,
        fontWeight: header || bold ? FontWeight.w800 : FontWeight.w500,
      ),
    ),
  );

  Widget _sectionTitle({
    required IconData icon,
    required String title,
    String? trailing,
  }) => Row(
    children: [
      Icon(icon, color: AppTheme.primaryOlive),
      const SizedBox(width: 8),
      Text(title, style: const TextStyle(fontWeight: FontWeight.w800)),
      const Spacer(),
      if (trailing != null)
        Text(trailing, style: const TextStyle(color: AppTheme.textHint)),
    ],
  );

  Widget _statusPill(PurchaseInvoiceRead invoice) => Container(
    constraints: const BoxConstraints(maxWidth: 128),
    padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 6),
    decoration: BoxDecoration(
      color: invoice.workflowColor.withValues(alpha: 0.12),
      borderRadius: BorderRadius.circular(20),
    ),
    child: Text(
      invoice.workflowLabel,
      maxLines: 2,
      overflow: TextOverflow.ellipsis,
      textAlign: TextAlign.center,
      style: TextStyle(
        color: invoice.workflowColor,
        fontSize: 11,
        fontWeight: FontWeight.bold,
      ),
    ),
  );

  Widget _headerFact({
    required IconData icon,
    required String label,
    required String value,
  }) => Container(
    constraints: const BoxConstraints(minHeight: 82),
    padding: const EdgeInsets.all(9),
    decoration: BoxDecoration(
      color: AppTheme.surfaceColor,
      border: Border.all(color: AppTheme.dividerColor),
      borderRadius: BorderRadius.circular(12),
    ),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisAlignment: MainAxisAlignment.center,
      children: [
        Icon(icon, size: 16, color: AppTheme.primaryOlive),
        const SizedBox(height: 4),
        Text(
          label,
          style: const TextStyle(fontSize: 11, color: AppTheme.textHint),
        ),
        const SizedBox(height: 2),
        Text(
          value,
          maxLines: 2,
          overflow: TextOverflow.ellipsis,
          style: const TextStyle(fontSize: 12, fontWeight: FontWeight.bold),
        ),
      ],
    ),
  );

  Widget _summaryFact({
    required IconData icon,
    required String label,
    required String value,
  }) => Container(
    constraints: const BoxConstraints(minHeight: 82),
    padding: const EdgeInsets.all(10),
    decoration: BoxDecoration(
      color: AppTheme.primaryOlive.withValues(alpha: 0.055),
      borderRadius: BorderRadius.circular(12),
      border: Border.all(color: AppTheme.primaryOlive.withValues(alpha: 0.13)),
    ),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisAlignment: MainAxisAlignment.center,
      children: [
        Icon(icon, size: 17, color: AppTheme.primaryOlive),
        const SizedBox(height: 5),
        Text(
          label,
          style: const TextStyle(fontSize: 11, color: AppTheme.textHint),
        ),
        const SizedBox(height: 2),
        Text(
          value,
          maxLines: 2,
          overflow: TextOverflow.ellipsis,
          style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w800),
        ),
      ],
    ),
  );

  Widget _summaryNote({
    required IconData icon,
    required String label,
    required String text,
  }) => Container(
    width: double.infinity,
    margin: const EdgeInsets.only(top: 8),
    padding: const EdgeInsets.all(10),
    decoration: BoxDecoration(
      color: AppTheme.surfaceColor,
      borderRadius: BorderRadius.circular(10),
      border: Border.all(color: AppTheme.dividerColor),
    ),
    child: Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Icon(icon, size: 18, color: AppTheme.primaryOlive),
        const SizedBox(width: 8),
        Expanded(
          child: RichText(
            text: TextSpan(
              style: DefaultTextStyle.of(context).style,
              children: [
                TextSpan(
                  text: '$label\n',
                  style: const TextStyle(
                    color: AppTheme.textHint,
                    fontSize: 11,
                  ),
                ),
                TextSpan(text: text),
              ],
            ),
          ),
        ),
      ],
    ),
  );

  Widget _protectedSummary(
    PurchaseInvoiceRead invoice,
    PurchaseInvoicePriceSnapshot prices,
  ) => Container(
    width: double.infinity,
    padding: const EdgeInsets.all(12),
    decoration: BoxDecoration(
      color: AppTheme.successColor.withValues(alpha: 0.08),
      borderRadius: BorderRadius.circular(12),
      border: Border.all(color: AppTheme.successColor.withValues(alpha: 0.18)),
    ),
    child: Row(
      children: [
        const Icon(Icons.verified_rounded, color: AppTheme.successColor),
        const SizedBox(width: 9),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text(
                'الإجمالي المعتمد',
                style: TextStyle(fontSize: 11, color: AppTheme.textHint),
              ),
              const SizedBox(height: 2),
              Text(
                '${_number(prices.invoiceTotal)} ${invoice.currency}',
                style: const TextStyle(fontWeight: FontWeight.w800),
              ),
            ],
          ),
        ),
        if (prices.accountingReference.isNotEmpty) ...[
          Container(width: 1, height: 34, color: AppTheme.dividerColor),
          const SizedBox(width: 9),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text(
                  'المرجع المحاسبي',
                  style: TextStyle(fontSize: 11, color: AppTheme.textHint),
                ),
                const SizedBox(height: 2),
                Text(
                  prices.accountingReference,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontWeight: FontWeight.w800),
                ),
              ],
            ),
          ),
        ],
      ],
    ),
  );

  Widget _footerActions(
    PurchaseInvoiceRead invoice,
    PurchaseInvoicePriceSnapshot? prices,
  ) {
    if (invoice.hasPendingAmendment) {
      return _pendingAmendmentFooter(invoice);
    }
    final action = _action(invoice, prices);
    final hasAction = action is! SizedBox;
    final mayEditInvoice =
        !invoice.hasPendingAmendment && _mayRequestAmendment(invoice);
    if (!hasAction && !mayEditInvoice) return const SizedBox.shrink();
    final prompt = !hasAction && mayEditInvoice
        ? 'يمكنك تعديل الفاتورة. سيُحفظ التعديل مباشرة أو ينتظر اعتماد من سبق له العمل عليها.'
        : _actionPrompt(invoice, hasAction);
    return SafeArea(
      top: false,
      child: Container(
        padding: const EdgeInsets.fromLTRB(16, 10, 16, 12),
        decoration: const BoxDecoration(
          color: AppTheme.cardColor,
          border: Border(top: BorderSide(color: AppTheme.dividerColor)),
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Icon(
                  hasAction ? Icons.task_alt_rounded : Icons.edit_note_rounded,
                  size: 18,
                  color: hasAction
                      ? invoice.status.color
                      : AppTheme.warningColor,
                ),
                const SizedBox(width: 7),
                Expanded(
                  child: Text(
                    prompt,
                    style: const TextStyle(
                      color: AppTheme.textHint,
                      height: 1.35,
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 9),
            if (hasAction && mayEditInvoice)
              Row(
                children: [
                  Expanded(child: action),
                  const SizedBox(width: 8),
                  Expanded(
                    child: OutlinedButton.icon(
                      key: const Key('request-purchase-amendment'),
                      onPressed: _submitting
                          ? null
                          : () => _requestAmendment(invoice, prices),
                      icon: const Icon(Icons.edit_note_rounded),
                      label: const Text('تعديل الفاتورة'),
                    ),
                  ),
                ],
              )
            else if (hasAction)
              SizedBox(width: double.infinity, child: action)
            else
              SizedBox(
                width: double.infinity,
                child: OutlinedButton.icon(
                  key: const Key('request-purchase-amendment'),
                  onPressed: _submitting
                      ? null
                      : () => _requestAmendment(invoice, prices),
                  icon: const Icon(Icons.edit_note_rounded),
                  label: const Text('تعديل الفاتورة'),
                ),
              ),
          ],
        ),
      ),
    );
  }

  Widget _pendingAmendmentFooter(
    PurchaseInvoiceRead invoice,
  ) => StreamBuilder<PurchaseInvoiceAmendment?>(
    stream: _service.watchAmendment(
      invoice.openAmendmentId,
      invoiceId: invoice.id,
    ),
    builder: (context, snapshot) {
      final amendment = snapshot.data;
      final hasError = snapshot.hasError;
      final mustDecide = amendment != null && _mayDecideAmendment(amendment);
      final message = hasError
          ? 'تعذر تحميل تفاصيل التعديل. أعد فتح الفاتورة بعد تحديث الصلاحيات.'
          : amendment == null
          ? 'جارٍ تحميل تفاصيل التعديل…'
          : _amendmentAudienceMessage(amendment);
      final color = hasError
          ? AppTheme.errorColor
          : mustDecide
          ? AppTheme.warningColor
          : AppTheme.primaryOlive;
      final icon = hasError
          ? Icons.error_outline_rounded
          : mustDecide
          ? Icons.pending_actions_rounded
          : Icons.info_outline_rounded;
      return SafeArea(
        top: false,
        child: Container(
          padding: const EdgeInsets.fromLTRB(16, 10, 16, 12),
          decoration: const BoxDecoration(
            color: AppTheme.cardColor,
            border: Border(top: BorderSide(color: AppTheme.dividerColor)),
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Icon(icon, color: color),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      message,
                      style: const TextStyle(
                        color: AppTheme.textHint,
                        height: 1.35,
                      ),
                    ),
                  ),
                ],
              ),
              if (mustDecide) ...[
                const SizedBox(height: 10),
                _amendmentDecisionButtons(invoice, amendment),
              ],
            ],
          ),
        ),
      );
    },
  );

  String _actionPrompt(PurchaseInvoiceRead invoice, bool hasAction) {
    if (hasAction) {
      return switch (invoice.status) {
        PurchaseInvoiceStatus.pendingReceiverReview =>
          'أكد الاستلام عند تطابق الكميات. عند وجود فرق استخدم تعديل الفاتورة ليُعتمد أولاً.',
        PurchaseInvoiceStatus.pendingPriceEntry =>
          'أدخل سعر كل مادة واعتمده لتنتقل الفاتورة إلى المحاسب.',
        PurchaseInvoiceStatus.pendingAccountingEntry =>
          'أكمل الأسعار إن لزم، ثم أدخل المرجع المحاسبي ورحّل الفاتورة.',
        _ => 'يوجد إجراء متاح لك على هذه الفاتورة.',
      };
    }
    return switch (invoice.status) {
      PurchaseInvoiceStatus.pendingReceiverReview =>
        'بانتظار مدير الفرع المستلم لتأكيد الكميات.',
      PurchaseInvoiceStatus.pendingPriceEntry =>
        'بانتظار المدير العام لاعتماد الأسعار.',
      PurchaseInvoiceStatus.pendingAccountingEntry =>
        'بانتظار المحاسب لإدخال المرجع والترحيل.',
      PurchaseInvoiceStatus.postedToAccounting =>
        'اكتملت الفاتورة وتم ترحيلها محاسبياً.',
      PurchaseInvoiceStatus.unknown =>
        'تعذر تحديد الإجراء التالي لهذه الفاتورة.',
    };
  }

  Widget _action(
    PurchaseInvoiceRead invoice,
    PurchaseInvoicePriceSnapshot? prices,
  ) {
    if (_submitting) return const Center(child: CircularProgressIndicator());
    if (widget.role == UserRole.manager &&
        widget.branchId == invoice.receivingBranchId &&
        invoice.status == PurchaseInvoiceStatus.pendingReceiverReview) {
      return FilledButton.icon(
        key: const Key('confirm-purchase-receipt'),
        onPressed: () => _confirmReceipt(invoice),
        icon: const Icon(Icons.inventory_rounded),
        label: const Text('تأكيد الكميات المستلمة'),
      );
    }
    if (widget.role == UserRole.collector &&
        invoice.status == PurchaseInvoiceStatus.pendingPriceEntry) {
      return FilledButton.icon(
        key: const Key('confirm-purchase-prices'),
        onPressed: () => _confirmPrices(invoice, prices),
        icon: const Icon(Icons.price_check_rounded),
        label: const Text('مراجعة واعتماد الأسعار'),
      );
    }
    if (widget.role == UserRole.accountant &&
        invoice.status == PurchaseInvoiceStatus.pendingAccountingEntry &&
        prices?.pricingState != 'confirmed') {
      return FilledButton.icon(
        key: const Key('confirm-purchase-prices'),
        onPressed: () => _confirmPrices(invoice, prices),
        icon: const Icon(Icons.price_check_rounded),
        label: const Text(
          '\u0645\u0631\u0627\u062c\u0639\u0629 \u0648\u0627\u0639\u062a\u0645\u0627\u062f \u0627\u0644\u0623\u0633\u0639\u0627\u0631',
        ),
      );
    }
    if (widget.role == UserRole.accountant &&
        invoice.status == PurchaseInvoiceStatus.pendingAccountingEntry) {
      return FilledButton.icon(
        key: const Key('post-purchase-accounting'),
        onPressed: () => _postAccounting(invoice),
        icon: const Icon(Icons.account_balance_rounded),
        label: const Text('الترحيل إلى النظام المحاسبي'),
      );
    }
    return const SizedBox.shrink();
  }

  Future<void> _confirmReceipt(PurchaseInvoiceRead invoice) async {
    final quantityControllers = {
      for (final item in invoice.items)
        item.id: TextEditingController(text: _number(item.orderedQuantity)),
    };
    final noteControllers = {
      for (final item in invoice.items) item.id: TextEditingController(),
    };
    final receiverNotes = TextEditingController();
    final accepted = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('تأكيد الاستلام'),
        content: SizedBox(
          width: 520,
          child: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                ...invoice.items.map(
                  (item) => Padding(
                    padding: const EdgeInsets.only(bottom: 12),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          item.displayName,
                          style: const TextStyle(fontWeight: FontWeight.bold),
                        ),
                        TextField(
                          controller: quantityControllers[item.id],
                          keyboardType: const TextInputType.numberWithOptions(
                            decimal: true,
                          ),
                          decoration: InputDecoration(
                            labelText: 'المستلم (${item.displayUnit})',
                          ),
                        ),
                        TextField(
                          controller: noteControllers[item.id],
                          decoration: const InputDecoration(
                            labelText: 'ملاحظة فرق (اختيارية)',
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
                TextField(
                  controller: receiverNotes,
                  decoration: const InputDecoration(
                    labelText: 'ملاحظات مدير الفرع',
                  ),
                ),
              ],
            ),
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(dialogContext, false),
            child: const Text('إلغاء'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(dialogContext, true),
            child: const Text('تأكيد'),
          ),
        ],
      ),
    );
    if (accepted != true) {
      for (final controller in [
        ...quantityControllers.values,
        ...noteControllers.values,
        receiverNotes,
      ]) {
        controller.dispose();
      }
      return;
    }
    final inputs = <PurchaseReceiptInput>[];
    var hasQuantityDifference = false;
    for (final item in invoice.items) {
      final received = double.tryParse(
        quantityControllers[item.id]!.text.trim(),
      );
      if (received == null || received < 0) {
        _message('تحقق من الكميات المستلمة.');
        return;
      }
      if (received != item.orderedQuantity) hasQuantityDifference = true;
      inputs.add(
        PurchaseReceiptInput(
          itemId: item.id,
          receivedQuantity: received,
          missingQuantity: (item.orderedQuantity - received)
              .clamp(0, double.infinity)
              .toDouble(),
          discrepancyNotes: noteControllers[item.id]!.text,
        ),
      );
    }
    if (hasQuantityDifference) {
      final changes = <PurchaseAmendmentItemChangeInput>[
        for (final item in invoice.items)
          if (double.tryParse(quantityControllers[item.id]!.text.trim()) !=
              item.orderedQuantity)
            PurchaseAmendmentItemChangeInput(
              itemId: item.id,
              orderedQuantity: double.parse(
                quantityControllers[item.id]!.text.trim(),
              ),
              lineNotes: noteControllers[item.id]!.text.trim().isEmpty
                  ? null
                  : noteControllers[item.id]!.text.trim(),
            ),
      ];
      await _run(
        () => _api.createAmendment(
          invoiceId: invoice.id,
          expectedRevision: invoice.revision,
          reason:
              'فرق في الكميات عند تأكيد استلام الفرع'
              '${receiverNotes.text.trim().isEmpty ? '' : ': ${receiverNotes.text.trim()}'}',
          itemChanges: changes,
          idempotencyKey: PurchaseInvoiceApiService.generateIdempotencyKey(),
        ),
      );
      if (mounted) {
        _message('تم تحويل فرق الكميات إلى طلب تعديل بانتظار الاعتمادات.');
      }
      for (final controller in [
        ...quantityControllers.values,
        ...noteControllers.values,
        receiverNotes,
      ]) {
        controller.dispose();
      }
      return;
    }
    await _run(
      () => _api.confirmReceipt(
        invoiceId: invoice.id,
        expectedRevision: invoice.revision,
        items: inputs,
        receiverNotes: receiverNotes.text,
        idempotencyKey: PurchaseInvoiceApiService.generateIdempotencyKey(),
      ),
    );
    for (final controller in [
      ...quantityControllers.values,
      ...noteControllers.values,
      receiverNotes,
    ]) {
      controller.dispose();
    }
  }

  Future<void> _confirmPrices(
    PurchaseInvoiceRead invoice,
    PurchaseInvoicePriceSnapshot? prices,
  ) async {
    final controllers = <String, TextEditingController>{};
    final suggestionTexts = <String, String>{};
    final priceService = ProductPriceService();
    for (final item in invoice.items) {
      ProductPriceLatest? latest;
      if (item.canonicalProductId.isNotEmpty &&
          item.canonicalUnitId.isNotEmpty) {
        latest = await priceService.fetchLatest(
          brandId: invoice.receivingBrandId,
          productId: item.canonicalProductId,
          unitId: item.canonicalUnitId,
          currency: invoice.currency,
        );
      }
      if (latest == null) {
        suggestionTexts[item.id] = 'لا يوجد سعر محفوظ؛ يلزم إدخال صريح.';
      } else if (latest.sourceType == 'catalog_manual') {
        suggestionTexts[item.id] = 'آخر سعر مقترح من تسعير دليل المواد.';
      } else {
        var sourceNumber = latest.sourceInvoiceNumber.trim();
        if (sourceNumber.isEmpty) {
          try {
            sourceNumber =
                await _service.fetchPurchaseNumber(latest.sourceInvoiceId) ??
                '';
          } catch (_) {
            // Legacy sources can be unavailable to this participant. Keep the
            // description useful without rendering an internal document ID.
          }
        }
        final source = sourceNumber.isEmpty
            ? 'فاتورة سابقة'
            : 'الفاتورة $sourceNumber';
        final date = latest.changedAt == null
            ? ''
            : ' — ${DateFormat('yyyy/MM/dd').format(latest.changedAt!)}';
        suggestionTexts[item.id] = 'آخر سعر مقترح من $source$date';
      }
      final provisional = prices?.provisionalPrices[item.id];
      controllers[item.id] = TextEditingController(
        text: provisional?.toString() ?? latest?.price.toString() ?? '',
      );
    }
    if (!mounted) return;
    final accepted = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('اعتماد الأسعار النهائية'),
        content: SizedBox(
          width: 520,
          child: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: invoice.items.map((item) {
                return Padding(
                  padding: const EdgeInsets.only(bottom: 12),
                  child: TextField(
                    controller: controllers[item.id],
                    keyboardType: const TextInputType.numberWithOptions(
                      decimal: true,
                    ),
                    decoration: InputDecoration(
                      labelText: '${item.displayName} — ${item.displayUnit}',
                      helperText: suggestionTexts[item.id],
                    ),
                  ),
                );
              }).toList(),
            ),
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(dialogContext, false),
            child: const Text('إلغاء'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(dialogContext, true),
            child: const Text('اعتماد صريح'),
          ),
        ],
      ),
    );
    if (accepted != true) {
      for (final controller in controllers.values) {
        controller.dispose();
      }
      return;
    }
    final inputs = <PurchasePriceInput>[];
    for (final item in invoice.items) {
      final value = double.tryParse(controllers[item.id]!.text.trim());
      if (value == null || value < 0) {
        _message('يجب إدخال سعر صالح لكل مادة.');
        return;
      }
      inputs.add(PurchasePriceInput(itemId: item.id, unitPrice: value));
    }
    await _run(
      () => _api.confirmPrices(
        invoiceId: invoice.id,
        expectedRevision: invoice.revision,
        items: inputs,
        idempotencyKey: PurchaseInvoiceApiService.generateIdempotencyKey(),
      ),
    );
    for (final controller in controllers.values) {
      controller.dispose();
    }
  }

  Future<void> _postAccounting(PurchaseInvoiceRead invoice) async {
    final tasks = await _service.loadInvoiceReviewTasks(invoice.id);
    final unresolved = tasks
        .where(
          (task) => !const {
            'linked_material',
            'newly_created_material',
            'synchronized',
          }.contains(task.status),
        )
        .toList();
    if (!mounted) return;
    final reference = TextEditingController();
    final notes = TextEditingController();
    final overrideReason = TextEditingController();
    var useOverride = false;
    final accepted = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => StatefulBuilder(
        builder: (context, setDialogState) => AlertDialog(
          title: const Text('الترحيل المحاسبي'),
          content: SizedBox(
            width: 480,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                TextField(
                  controller: reference,
                  decoration: const InputDecoration(
                    labelText: 'المرجع المحاسبي',
                  ),
                ),
                TextField(
                  controller: notes,
                  decoration: const InputDecoration(
                    labelText: 'ملاحظات المحاسب (محمية)',
                  ),
                ),
                if (unresolved.isNotEmpty) ...[
                  CheckboxListTile(
                    value: useOverride,
                    title: Text(
                      'استخدام استثناء مدقق (${unresolved.length} مواد غير محلولة)',
                    ),
                    onChanged: (value) =>
                        setDialogState(() => useOverride = value == true),
                  ),
                  if (useOverride)
                    TextField(
                      key: const Key('purchase-override-reason'),
                      controller: overrideReason,
                      decoration: const InputDecoration(
                        labelText: 'سبب الاستثناء الإلزامي',
                      ),
                    ),
                ],
              ],
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(dialogContext, false),
              child: const Text('إلغاء'),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(dialogContext, true),
              child: const Text('ترحيل'),
            ),
          ],
        ),
      ),
    );
    if (accepted != true ||
        reference.text.trim().isEmpty ||
        (unresolved.isNotEmpty &&
            (!useOverride || overrideReason.text.trim().isEmpty))) {
      if (accepted == true) {
        _message('أكمل المرجع وسبب الاستثناء عند استخدامه.');
      }
      return;
    }
    await _run(
      () => _api.postAccounting(
        invoiceId: invoice.id,
        expectedRevision: invoice.revision,
        accountingReference: reference.text,
        accountantNotes: notes.text,
        overrideUnresolvedMaterials: useOverride,
        overrideReason: overrideReason.text,
        idempotencyKey: PurchaseInvoiceApiService.generateIdempotencyKey(),
      ),
    );
    reference.dispose();
    notes.dispose();
    overrideReason.dispose();
  }

  Widget _amendmentSection(
    PurchaseInvoiceRead invoice,
    PurchaseInvoicePriceSnapshot? prices,
  ) {
    if (!invoice.hasPendingAmendment) {
      return const SizedBox.shrink();
    }
    return StreamBuilder<PurchaseInvoiceAmendment?>(
      stream: _service.watchAmendment(
        invoice.openAmendmentId,
        invoiceId: invoice.id,
      ),
      builder: (context, snapshot) {
        final amendment = snapshot.data;
        if (snapshot.hasError) {
          return const Card(
            child: Padding(
              padding: EdgeInsets.all(12),
              child: Text(
                'تعذر تحميل بطاقة التعديل. أعد فتح الفاتورة بعد تحديث الصلاحيات.',
                style: TextStyle(color: AppTheme.errorColor),
              ),
            ),
          );
        }
        if (amendment == null) {
          return const Card(
            child: Padding(
              padding: EdgeInsets.all(12),
              child: Text('جارٍ تحميل طلب التعديل...'),
            ),
          );
        }
        return _amendmentCard(invoice, amendment);
      },
    );
  }

  bool _mayRequestAmendment(PurchaseInvoiceRead invoice) {
    if (!const {
      PurchaseInvoiceStatus.pendingReceiverReview,
      PurchaseInvoiceStatus.pendingPriceEntry,
      PurchaseInvoiceStatus.pendingAccountingEntry,
    }.contains(invoice.status)) {
      return false;
    }
    final uid = _currentUid;
    if (widget.role == UserRole.manager &&
        widget.branchId == invoice.receivingBranchId) {
      return true;
    }
    if (uid.isNotEmpty) return invoice.amendmentParticipantUids.contains(uid);
    // Fixtures and offline previews do not have an authenticated user. Keep
    // the role-only fallback there; the server remains the authority.
    return widget.role != UserRole.admin &&
        (widget.role != UserRole.manager ||
            widget.branchId == invoice.receivingBranchId);
  }

  Widget _amendmentCard(
    PurchaseInvoiceRead invoice,
    PurchaseInvoiceAmendment amendment,
  ) {
    final currentUid = _currentUid;
    final mayDecide = _mayDecideAmendment(amendment);
    final mayApplyImmediately =
        amendment.status == 'pending' &&
        currentUid.isNotEmpty &&
        amendment.approvedBy(currentUid) &&
        amendment.pendingApprovers.isEmpty;
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Row(
              children: [
                Icon(Icons.edit_note_rounded),
                SizedBox(width: 8),
                Text(
                  'تعديل فاتورة المشتريات',
                  style: TextStyle(fontWeight: FontWeight.bold),
                ),
              ],
            ),
            const SizedBox(height: 8),
            Text('التعديل بواسطة: ${amendment.requestedByName}'),
            Text('السبب: ${amendment.reason}'),
            if (amendment.includesProtectedPriceChanges)
              Text(
                _mayReadPrices
                    ? 'يتضمن الطلب تعديلاً مالياً محمياً.'
                    : 'يتضمن الطلب تعديلاً مالياً محمياً دون عرض القيم.',
              ),
            const SizedBox(height: 8),
            ...amendment.changes.entries.map(
              (entry) => Text(
                '${_amendmentFieldLabel(entry.key)}: '
                '${entry.value['before'] ?? '-'} ← ${entry.value['after'] ?? '-'}',
              ),
            ),
            ...amendment.salePriceChanges.map((change) {
              final id = change['item_id']?.toString() ?? '';
              final matching = invoice.items.where((item) => item.id == id);
              final label =
                  change['material_name']?.toString() ??
                  (matching.isEmpty ? 'المادة' : matching.first.displayName);
              final nextCurrency =
                  amendment.changes['currency']?['after']?.toString() ??
                  invoice.currency;
              return Text(
                'سعر بيع $label: ${change['before'] ?? 'غير محدد'} ${invoice.currency} ← ${change['after'] ?? 'غير محدد'} $nextCurrency',
              );
            }),
            if (amendment.hasItemChanges) _amendmentItems(invoice, amendment),
            const SizedBox(height: 8),
            Text(
              'تمت الموافقة: '
              '${amendment.approvals.map((actor) => actor.name).where((name) => name.isNotEmpty).join('، ')}',
            ),
            Text(
              'بانتظار: '
              '${amendment.pendingApprovers.map((actor) => actor.name).where((name) => name.isNotEmpty).join('، ')}',
            ),
            const SizedBox(height: 4),
            Text(
              'حالة دورك: ${_amendmentAudienceMessage(amendment)}',
              style: TextStyle(
                color: mayDecide ? AppTheme.warningColor : AppTheme.textHint,
                height: 1.3,
              ),
            ),
            if (amendment.rejectionReason.isNotEmpty)
              Text('سبب الرفض: ${amendment.rejectionReason}'),
            if (_mayReadPrices && amendment.includesProtectedPriceChanges)
              _protectedAmendmentPrices(amendment),
            if (mayDecide) ...[
              const SizedBox(height: 10),
              _amendmentDecisionButtons(invoice, amendment),
            ],
            if (mayApplyImmediately) ...[
              const SizedBox(height: 10),
              FilledButton.icon(
                onPressed: _submitting
                    ? null
                    : () => _decideAmendment(
                        invoice,
                        amendment,
                        decision: 'apply',
                      ),
                icon: const Icon(Icons.save_alt_rounded),
                label: const Text('تطبيق التعديل الآن'),
              ),
            ],
          ],
        ),
      ),
    );
  }

  bool _mayDecideAmendment(PurchaseInvoiceAmendment amendment) {
    final currentUid = _currentUid;
    return amendment.status == 'pending' &&
        currentUid.isNotEmpty &&
        amendment.requiredApprovers.any((actor) => actor.uid == currentUid) &&
        !amendment.approvedBy(currentUid);
  }

  String _amendmentAudienceMessage(PurchaseInvoiceAmendment amendment) {
    final currentUid = _currentUid;
    final waitingNames = amendment.pendingApprovers
        .map((actor) => actor.name.trim())
        .where((name) => name.isNotEmpty)
        .join('، ');
    if (_mayDecideAmendment(amendment)) {
      return 'هذا التعديل ينتظر قرارك. راجعه ثم وافق عليه أو ارفضه.';
    }
    if (currentUid.isNotEmpty && amendment.approvedBy(currentUid)) {
      return waitingNames.isEmpty
          ? 'تم تسجيل موافقتك، ويجري تطبيق التعديل.'
          : 'تم تسجيل موافقتك. بانتظار: $waitingNames.';
    }
    return waitingNames.isEmpty
        ? 'اكتملت الموافقات ويجري تطبيق التعديل.'
        : 'لا يتطلب التعديل إجراء منك الآن. بانتظار: $waitingNames.';
  }

  Widget _amendmentDecisionButtons(
    PurchaseInvoiceRead invoice,
    PurchaseInvoiceAmendment amendment,
  ) => Wrap(
    spacing: 8,
    children: [
      FilledButton(
        key: const Key('approve-purchase-amendment'),
        onPressed: _submitting
            ? null
            : () => _reviewAndApproveAmendment(invoice, amendment),
        child: const Text('موافقة على التعديل'),
      ),
      OutlinedButton(
        key: const Key('reject-purchase-amendment'),
        onPressed: _submitting
            ? null
            : () => _rejectAmendment(invoice, amendment),
        child: const Text('رفض التعديل'),
      ),
    ],
  );

  /// An approval is consequential: show the complete public change set before
  /// submitting it, rather than making the reviewer infer it from the small
  /// summary card behind the footer.
  Future<void> _reviewAndApproveAmendment(
    PurchaseInvoiceRead invoice,
    PurchaseInvoiceAmendment amendment,
  ) async {
    final approved = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Row(
          children: [
            Icon(Icons.fact_check_outlined, color: AppTheme.primaryOlive),
            SizedBox(width: 8),
            Expanded(child: Text('مراجعة التعديل قبل الموافقة')),
          ],
        ),
        content: SizedBox(
          width: 520,
          child: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  'الفاتورة: ${invoice.purchaseNumber}',
                  style: const TextStyle(fontWeight: FontWeight.w800),
                ),
                const SizedBox(height: 8),
                Text('سبب التعديل: ${amendment.reason}'),
                const SizedBox(height: 16),
                const Text(
                  'التغييرات المقترحة',
                  style: TextStyle(fontWeight: FontWeight.w800),
                ),
                const SizedBox(height: 8),
                if (amendment.changes.isEmpty &&
                    !amendment.hasItemChanges &&
                    !amendment.includesProtectedPriceChanges)
                  const Text('لا توجد تفاصيل عامة متاحة لهذا التعديل.')
                else ...[
                  ...amendment.changes.entries.map(
                    (entry) => _amendmentReviewRow(
                      label: _amendmentFieldLabel(entry.key),
                      before: entry.value['before']?.toString() ?? '-',
                      after: entry.value['after']?.toString() ?? '-',
                    ),
                  ),
                  if (amendment.hasItemChanges)
                    _amendmentReviewItems(invoice, amendment),
                  if (amendment.includesProtectedPriceChanges)
                    const Padding(
                      padding: EdgeInsets.only(top: 10),
                      child: Text(
                        'يتضمن الطلب تعديلاً مالياً. تعرض القيم فقط للأدوار المخوّلة.',
                        style: TextStyle(color: AppTheme.textHint),
                      ),
                    ),
                ],
              ],
            ),
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(dialogContext, false),
            child: const Text('رجوع'),
          ),
          FilledButton.icon(
            onPressed: () => Navigator.pop(dialogContext, true),
            icon: const Icon(Icons.check_rounded),
            label: const Text('موافقة نهائية'),
          ),
        ],
      ),
    );
    if (approved == true) {
      await _decideAmendment(invoice, amendment, decision: 'approve');
    }
  }

  Widget _amendmentReviewRow({
    required String label,
    required String before,
    required String after,
  }) => Container(
    width: double.infinity,
    margin: const EdgeInsets.only(top: 8),
    padding: const EdgeInsets.all(10),
    decoration: BoxDecoration(
      color: AppTheme.oliveSurface.withValues(alpha: 0.55),
      borderRadius: BorderRadius.circular(12),
    ),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(label, style: const TextStyle(fontWeight: FontWeight.w700)),
        const SizedBox(height: 4),
        Text('$before  ←  $after', style: const TextStyle(height: 1.35)),
      ],
    ),
  );

  Widget _amendmentReviewItems(
    PurchaseInvoiceRead invoice,
    PurchaseInvoiceAmendment amendment,
  ) => StreamBuilder<List<PurchaseInvoiceAmendmentItem>>(
    stream: _service.watchAmendmentItems(amendment.id, invoiceId: invoice.id),
    builder: (context, snapshot) {
      final items = snapshot.data ?? const [];
      if (items.isEmpty) {
        return Padding(
          padding: const EdgeInsets.only(top: 10),
          child: Text(
            amendment.itemChangeCount > 0
                ? 'يشمل الطلب تعديل ${amendment.itemChangeCount} مادة.'
                : 'يشمل الطلب تعديلات على المواد.',
          ),
        );
      }
      return Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const SizedBox(height: 12),
          const Text(
            'تعديلات المواد',
            style: TextStyle(fontWeight: FontWeight.w800),
          ),
          ...items.map(
            (item) => _amendmentReviewRow(
              label: _amendmentItemLabel(item),
              before: item.operation == 'add'
                  ? 'مادة جديدة'
                  : '${item.before.productName} — ${item.before.unitValue} — ${_number(item.before.orderedQuantity)}',
              after: item.operation == 'remove'
                  ? 'إزالة المادة من الفاتورة'
                  : '${item.after.productName} — ${item.after.unitValue} — ${_number(item.after.orderedQuantity)}',
            ),
          ),
        ],
      );
    },
  );

  Widget _protectedAmendmentPrices(PurchaseInvoiceAmendment amendment) =>
      StreamBuilder<PurchaseInvoiceAmendmentPrice?>(
        stream: _service.watchProtectedAmendmentPrices(amendment.id),
        builder: (context, snapshot) {
          final values = snapshot.data;
          if (values == null) return const SizedBox.shrink();
          return Padding(
            padding: const EdgeInsets.only(top: 8),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: values.items
                  .map(
                    (item) => Text(
                      'سعر محمي: ${_number(item.oldUnitPrice)} ← '
                      '${_number(item.newUnitPrice)} ${values.currency}',
                    ),
                  )
                  .toList(growable: false),
            ),
          );
        },
      );

  Widget _amendmentItems(
    PurchaseInvoiceRead invoice,
    PurchaseInvoiceAmendment amendment,
  ) => StreamBuilder<List<PurchaseInvoiceAmendmentItem>>(
    stream: _service.watchAmendmentItems(amendment.id, invoiceId: invoice.id),
    builder: (context, snapshot) {
      final items = snapshot.data ?? const [];
      if (items.isEmpty) {
        return const Padding(
          padding: EdgeInsets.only(top: 8),
          child: Text('يتضمن الطلب تعديلات تشغيلية على المواد.'),
        );
      }
      return Padding(
        padding: const EdgeInsets.only(top: 8),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Text(
              'تعديلات المواد المقترحة',
              style: TextStyle(fontWeight: FontWeight.bold),
            ),
            ...items.map(
              (item) => Padding(
                padding: const EdgeInsets.only(top: 4),
                child: Text(
                  item.operation == 'add'
                      ? 'إضافة: ${item.after.productName} '
                            '(${item.after.unitValue}، ${_number(item.after.orderedQuantity)})'
                      : item.operation == 'remove'
                      ? 'إزالة: ${item.before.productName} '
                            '(${item.before.unitValue}، ${_number(item.before.orderedQuantity)})'
                      : '${item.before.productName} (${item.before.unitValue}، '
                            '${_number(item.before.orderedQuantity)}) ← '
                            '${item.after.productName} (${item.after.unitValue}، '
                            '${_number(item.after.orderedQuantity)})',
                ),
              ),
            ),
          ],
        ),
      );
    },
  );

  String _amendmentFieldLabel(String field) => switch (field) {
    'supplier_name' => 'المورد',
    'supplier_invoice_number' => 'رقم فاتورة المورد',
    'supplier_invoice_date' => 'تاريخ فاتورة المورد',
    'general_manager_notes' => 'ملاحظات المدير العام',
    'currency' => 'عملة الفاتورة',
    _ => field,
  };

  String _amendmentItemLabel(PurchaseInvoiceAmendmentItem item) =>
      switch (item.operation) {
        'add' => 'إضافة مادة جديدة',
        'remove' => 'إزالة مادة',
        _ =>
          item.before.productName.isEmpty
              ? 'المادة ${item.lineNumber}'
              : item.before.productName,
      };

  Future<void> _requestAmendment(
    PurchaseInvoiceRead invoice,
    PurchaseInvoicePriceSnapshot? prices,
  ) async {
    final reason = TextEditingController();
    final supplier = TextEditingController(text: invoice.supplierName);
    final supplierNumber = TextEditingController(
      text: invoice.supplierInvoiceNumber,
    );
    final supplierDate = TextEditingController(
      text: invoice.supplierInvoiceDate,
    );
    final notes = TextEditingController(text: invoice.generalManagerNotes);
    var selectedCurrency = invoice.currency;
    // A purchase line remains amendable until accounting posting. Any people
    // who have already acted on the invoice still approve the same amendment
    // before it is applied on the server.
    final itemDrafts =
        invoice.status != PurchaseInvoiceStatus.postedToAccounting
        ? invoice.items
              .map(_PurchaseAmendmentItemDraft.new)
              .toList(growable: true)
        : const <_PurchaseAmendmentItemDraft>[];
    final addedItemDrafts = <_PurchaseAmendmentAddedDraft>[];
    final priceControllers = <String, TextEditingController>{
      if (_mayReadPrices)
        for (final item in invoice.items)
          item.id: TextEditingController(
            text: prices?.provisionalPrices[item.id]?.toString() ?? '',
          ),
    };
    final availableSalePrices = invoice.salePricesAvailable
        ? invoice.salePrices
        : prices?.salePrices;
    final saleControllers = <String, TextEditingController>{
      if (availableSalePrices != null)
        for (final item in invoice.items)
          item.id: TextEditingController(
            text: availableSalePrices[item.id]?.toString() ?? '',
          ),
    };
    void disposeDraftControllers() {
      for (final controller in [
        reason,
        supplier,
        supplierNumber,
        supplierDate,
        notes,
        ...priceControllers.values,
        ...saleControllers.values,
      ]) {
        controller.dispose();
      }
      for (final draft in itemDrafts) {
        draft.dispose();
      }
      for (final draft in addedItemDrafts) {
        draft.dispose();
      }
    }

    final accepted = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => StatefulBuilder(
        builder: (context, setDialogState) => Dialog(
          insetPadding: const EdgeInsets.symmetric(
            horizontal: 20,
            vertical: 24,
          ),
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(26),
          ),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 560, maxHeight: 720),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(20, 22, 20, 16),
              child: Column(
                children: [
                  Row(
                    children: [
                      Container(
                        width: 44,
                        height: 44,
                        alignment: Alignment.center,
                        decoration: BoxDecoration(
                          color: AppTheme.oliveSurface,
                          borderRadius: BorderRadius.circular(14),
                        ),
                        child: const Icon(
                          Icons.edit_note_rounded,
                          color: AppTheme.primaryOlive,
                        ),
                      ),
                      const SizedBox(width: 12),
                      const Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              'تعديل فاتورة المشتريات',
                              style: TextStyle(
                                fontSize: 19,
                                fontWeight: FontWeight.w800,
                              ),
                            ),
                            SizedBox(height: 3),
                            Text(
                              'حدّد التغييرات ثم احفظها للمراجعة.',
                              style: TextStyle(
                                color: AppTheme.textHint,
                                fontSize: 12,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 16),
                  Expanded(
                    child: SingleChildScrollView(
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          Container(
                            padding: const EdgeInsets.all(13),
                            decoration: BoxDecoration(
                              color: AppTheme.oliveSurface.withValues(
                                alpha: 0.62,
                              ),
                              borderRadius: BorderRadius.circular(16),
                            ),
                            child: const Row(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Icon(
                                  Icons.info_outline_rounded,
                                  color: AppTheme.primaryOlive,
                                ),
                                SizedBox(width: 9),
                                Expanded(
                                  child: Text(
                                    'يُطبّق التعديل مباشرة إذا كنت الطرف الوحيد الذي عمل على الفاتورة، وإلا ينتظر موافقة كل من شارك فيها.',
                                    style: TextStyle(
                                      fontSize: 12,
                                      height: 1.45,
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          ),
                          const SizedBox(height: 16),
                          TextField(
                            controller: reason,
                            maxLines: 2,
                            decoration: const InputDecoration(
                              labelText: 'سبب التعديل *',
                              hintText: 'مثال: تصحيح رقم الفاتورة أو السعر',
                            ),
                          ),
                          const SizedBox(height: 18),
                          const _AmendmentDialogSectionTitle(
                            icon: Icons.storefront_outlined,
                            title: 'بيانات المورد والفاتورة',
                          ),
                          const SizedBox(height: 8),
                          Container(
                            padding: const EdgeInsets.all(12),
                            decoration: BoxDecoration(
                              color: AppTheme.goldSurface,
                              border: Border.all(color: AppTheme.dividerColor),
                              borderRadius: BorderRadius.circular(18),
                            ),
                            child: Column(
                              children: [
                                TextField(
                                  controller: supplier,
                                  decoration: const InputDecoration(
                                    labelText: 'اسم المورد',
                                    prefixIcon: Icon(Icons.store_outlined),
                                  ),
                                ),
                                const SizedBox(height: 10),
                                DropdownButtonFormField<String>(
                                  initialValue: selectedCurrency,
                                  isExpanded: true,
                                  decoration: const InputDecoration(
                                    labelText: 'عملة الفاتورة',
                                    prefixIcon: Icon(Icons.payments_outlined),
                                    helperText:
                                        'تغيير العملة يلغي الأسعار المحفوظة حتى تُعتمد بالعملة الجديدة.',
                                  ),
                                  items: PurchaseInvoiceApiService
                                      .supportedCurrencies
                                      .map(
                                        (currency) => DropdownMenuItem(
                                          value: currency,
                                          child: Text(currency),
                                        ),
                                      )
                                      .toList(growable: false),
                                  onChanged: (value) => setDialogState(() {
                                    final next = value ?? invoice.currency;
                                    if (next != selectedCurrency) {
                                      // Values cannot be carried between
                                      // currencies. Keep the price editor
                                      // visible, but require deliberate new
                                      // values in the selected currency.
                                      for (final controller
                                          in priceControllers.values) {
                                        controller.clear();
                                      }
                                      for (final controller
                                          in saleControllers.values) {
                                        controller.clear();
                                      }
                                      for (final draft in addedItemDrafts) {
                                        draft.salePrice.clear();
                                      }
                                    }
                                    selectedCurrency = next;
                                  }),
                                ),
                                const SizedBox(height: 10),
                                TextField(
                                  controller: supplierNumber,
                                  decoration: const InputDecoration(
                                    labelText: 'رقم فاتورة المورد',
                                    prefixIcon: Icon(Icons.tag_outlined),
                                  ),
                                ),
                                const SizedBox(height: 10),
                                TextField(
                                  controller: supplierDate,
                                  decoration: const InputDecoration(
                                    labelText: 'تاريخ فاتورة المورد',
                                    hintText: 'YYYY-MM-DD',
                                    prefixIcon: Icon(
                                      Icons.calendar_today_outlined,
                                    ),
                                  ),
                                ),
                                const SizedBox(height: 10),
                                TextField(
                                  controller: notes,
                                  maxLines: 2,
                                  decoration: const InputDecoration(
                                    labelText: 'ملاحظات إضافية (اختيارية)',
                                    alignLabelWithHint: true,
                                  ),
                                ),
                              ],
                            ),
                          ),
                          if (itemDrafts.isNotEmpty) ...[
                            const SizedBox(height: 18),
                            Material(
                              shape: RoundedRectangleBorder(
                                side: const BorderSide(
                                  color: AppTheme.dividerColor,
                                ),
                                borderRadius: BorderRadius.circular(18),
                              ),
                              color: AppTheme.goldSurface,
                              child: Theme(
                                data: Theme.of(
                                  context,
                                ).copyWith(dividerColor: Colors.transparent),
                                child: ExpansionTile(
                                  initiallyExpanded: true,
                                  leading: const Icon(
                                    Icons.inventory_2_outlined,
                                    color: AppTheme.primaryOlive,
                                  ),
                                  title: const Text(
                                    'تعديل المواد والكميات',
                                    style: TextStyle(
                                      fontWeight: FontWeight.w800,
                                    ),
                                  ),
                                  subtitle: const Text(
                                    'بدّل أو أزل مادة، أو أضف مادة من الكتالوج',
                                    style: TextStyle(fontSize: 11),
                                  ),
                                  childrenPadding: const EdgeInsets.fromLTRB(
                                    12,
                                    0,
                                    12,
                                    14,
                                  ),
                                  children: [
                                    Align(
                                      alignment:
                                          AlignmentDirectional.centerStart,
                                      child: TextButton.icon(
                                        onPressed: () async {
                                          final selection =
                                              await showPurchaseCatalogPicker(
                                                dialogContext,
                                                brandId:
                                                    invoice.receivingBrandId,
                                                service: _catalog,
                                              );
                                          if (selection != null) {
                                            setDialogState(
                                              () => addedItemDrafts.add(
                                                _PurchaseAmendmentAddedDraft(
                                                  selection,
                                                ),
                                              ),
                                            );
                                          }
                                        },
                                        icon: const Icon(
                                          Icons.add_circle_outline_rounded,
                                        ),
                                        label: const Text(
                                          'إضافة مادة من الكتالوج',
                                        ),
                                      ),
                                    ),
                                    ...itemDrafts.map(
                                      (draft) => Container(
                                        margin: const EdgeInsets.only(top: 10),
                                        padding: const EdgeInsets.all(12),
                                        decoration: BoxDecoration(
                                          color: AppTheme.cardColor,
                                          borderRadius: BorderRadius.circular(
                                            16,
                                          ),
                                          border: Border.all(
                                            color: AppTheme.dividerColor,
                                          ),
                                        ),
                                        child: Column(
                                          crossAxisAlignment:
                                              CrossAxisAlignment.stretch,
                                          children: [
                                            Row(
                                              children: [
                                                Expanded(
                                                  child: Text(
                                                    '${draft.displayName} — ${draft.displayUnit}',
                                                    style: TextStyle(
                                                      fontWeight:
                                                          FontWeight.w700,
                                                      decoration: draft.remove
                                                          ? TextDecoration
                                                                .lineThrough
                                                          : null,
                                                    ),
                                                  ),
                                                ),
                                                if (!draft.original.isUnmatched)
                                                  IconButton(
                                                    tooltip: draft.remove
                                                        ? 'إبقاء المادة'
                                                        : 'إزالة المادة',
                                                    onPressed: () =>
                                                        setDialogState(
                                                          () => draft.remove =
                                                              !draft.remove,
                                                        ),
                                                    icon: Icon(
                                                      draft.remove
                                                          ? Icons
                                                                .restore_from_trash_rounded
                                                          : Icons
                                                                .delete_outline_rounded,
                                                      color: draft.remove
                                                          ? AppTheme
                                                                .primaryOlive
                                                          : AppTheme.errorColor,
                                                    ),
                                                  ),
                                              ],
                                            ),
                                            if (draft.remove)
                                              const Padding(
                                                padding: EdgeInsets.only(
                                                  top: 6,
                                                ),
                                                child: Text(
                                                  'ستُحذف هذه المادة بعد اعتماد كل الأطراف.',
                                                  style: TextStyle(
                                                    color: AppTheme.errorColor,
                                                    fontSize: 12,
                                                  ),
                                                ),
                                              )
                                            else ...[
                                              if (!draft.original.isUnmatched)
                                                Align(
                                                  alignment:
                                                      AlignmentDirectional
                                                          .centerStart,
                                                  child: TextButton.icon(
                                                    onPressed: () async {
                                                      final selection =
                                                          await showPurchaseCatalogPicker(
                                                            dialogContext,
                                                            brandId: invoice
                                                                .receivingBrandId,
                                                            service: _catalog,
                                                          );
                                                      if (selection != null) {
                                                        setDialogState(() {
                                                          if (selection
                                                                      .product
                                                                      .id !=
                                                                  draft
                                                                      .original
                                                                      .canonicalProductId ||
                                                              selection
                                                                      .unit
                                                                      .id !=
                                                                  draft
                                                                      .original
                                                                      .canonicalUnitId) {
                                                            saleControllers[draft
                                                                    .original
                                                                    .id]
                                                                ?.clear();
                                                          }
                                                          draft.selection =
                                                              selection;
                                                        });
                                                      }
                                                    },
                                                    icon: const Icon(
                                                      Icons.swap_horiz_rounded,
                                                    ),
                                                    label: const Text(
                                                      'اختيار مادة أو وحدة أخرى',
                                                    ),
                                                  ),
                                                )
                                              else
                                                const Padding(
                                                  padding: EdgeInsets.only(
                                                    bottom: 8,
                                                  ),
                                                  child: Text(
                                                    'هذه المادة بانتظار مراجعة الكتالوج؛ يمكن تعديل الكمية والملاحظة فقط.',
                                                    style: TextStyle(
                                                      color: AppTheme.textHint,
                                                      fontSize: 12,
                                                    ),
                                                  ),
                                                ),
                                              TextField(
                                                controller: draft.quantity,
                                                keyboardType:
                                                    const TextInputType.numberWithOptions(
                                                      decimal: true,
                                                    ),
                                                decoration:
                                                    const InputDecoration(
                                                      labelText: 'الكمية',
                                                    ),
                                              ),
                                              const SizedBox(height: 8),
                                              TextField(
                                                controller: draft.notes,
                                                maxLines: 2,
                                                decoration: const InputDecoration(
                                                  labelText:
                                                      'ملاحظة البند (اختيارية)',
                                                ),
                                              ),
                                            ],
                                          ],
                                        ),
                                      ),
                                    ),
                                    ...addedItemDrafts.map(
                                      (draft) => Container(
                                        margin: const EdgeInsets.only(top: 10),
                                        padding: const EdgeInsets.all(12),
                                        decoration: BoxDecoration(
                                          color: AppTheme.oliveSurface,
                                          borderRadius: BorderRadius.circular(
                                            16,
                                          ),
                                          border: Border.all(
                                            color: AppTheme.dividerColor,
                                          ),
                                        ),
                                        child: Column(
                                          crossAxisAlignment:
                                              CrossAxisAlignment.stretch,
                                          children: [
                                            Row(
                                              children: [
                                                Expanded(
                                                  child: Text(
                                                    '${draft.selection.product.name} — ${draft.selection.unit.displayValue}',
                                                    style: const TextStyle(
                                                      fontWeight:
                                                          FontWeight.w700,
                                                    ),
                                                  ),
                                                ),
                                                IconButton(
                                                  tooltip: 'إلغاء إضافة المادة',
                                                  onPressed: () =>
                                                      setDialogState(() {
                                                        addedItemDrafts.remove(
                                                          draft,
                                                        );
                                                        draft.dispose();
                                                      }),
                                                  icon: const Icon(
                                                    Icons.close_rounded,
                                                    color: AppTheme.errorColor,
                                                  ),
                                                ),
                                              ],
                                            ),
                                            const SizedBox(height: 8),
                                            TextField(
                                              controller: draft.quantity,
                                              keyboardType:
                                                  const TextInputType.numberWithOptions(
                                                    decimal: true,
                                                  ),
                                              decoration: const InputDecoration(
                                                labelText: 'الكمية',
                                              ),
                                            ),
                                            const SizedBox(height: 8),
                                            TextField(
                                              controller: draft.notes,
                                              maxLines: 2,
                                              decoration: const InputDecoration(
                                                labelText:
                                                    'ملاحظة البند (اختيارية)',
                                              ),
                                            ),
                                            const SizedBox(height: 8),
                                            TextField(
                                              controller: draft.salePrice,
                                              keyboardType:
                                                  const TextInputType.numberWithOptions(
                                                    decimal: true,
                                                  ),
                                              decoration: InputDecoration(
                                                labelText:
                                                    'سعر البيع (اختياري) — $selectedCurrency',
                                              ),
                                            ),
                                          ],
                                        ),
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                            ),
                          ],
                          if (_mayReadPrices) ...[
                            const SizedBox(height: 8),
                            Theme(
                              data: Theme.of(
                                context,
                              ).copyWith(dividerColor: Colors.transparent),
                              child: Material(
                                shape: RoundedRectangleBorder(
                                  side: const BorderSide(
                                    color: AppTheme.dividerColor,
                                  ),
                                  borderRadius: BorderRadius.circular(18),
                                ),
                                color: AppTheme.goldSurface,
                                child: ExpansionTile(
                                  leading: const Icon(
                                    Icons.price_check_rounded,
                                    color: AppTheme.primaryOlive,
                                  ),
                                  title: const Text(
                                    'تعديل الأسعار المحمية',
                                    style: TextStyle(
                                      fontWeight: FontWeight.w700,
                                    ),
                                  ),
                                  subtitle: Text(
                                    selectedCurrency == invoice.currency
                                        ? 'اختياري — اترك الحقول كما هي إن لم تتغير الأسعار'
                                        : 'أدخل الأسعار الجديدة بعملة $selectedCurrency قبل حفظ التعديل',
                                    style: const TextStyle(fontSize: 11),
                                  ),
                                  childrenPadding: const EdgeInsets.fromLTRB(
                                    12,
                                    0,
                                    12,
                                    14,
                                  ),
                                  children: invoice.items
                                      .map(
                                        (item) => Padding(
                                          padding: const EdgeInsets.only(
                                            top: 10,
                                          ),
                                          child: TextField(
                                            controller:
                                                priceControllers[item.id],
                                            keyboardType:
                                                const TextInputType.numberWithOptions(
                                                  decimal: true,
                                                ),
                                            decoration: InputDecoration(
                                              labelText:
                                                  'سعر ${item.displayName} (${item.displayUnit}) — $selectedCurrency',
                                              prefixIcon: const Icon(
                                                Icons.payments_outlined,
                                              ),
                                            ),
                                          ),
                                        ),
                                      )
                                      .toList(growable: false),
                                ),
                              ),
                            ),
                          ],
                          if (availableSalePrices != null) ...[
                            const SizedBox(height: 8),
                            ExpansionTile(
                              leading: const Icon(Icons.sell_outlined),
                              title: const Text('تعديل أسعار البيع'),
                              subtitle: const Text(
                                'اختياري — يطبق بعد موافقة المشاركين',
                              ),
                              children: invoice.items
                                  .map(
                                    (item) => Padding(
                                      padding: const EdgeInsets.only(top: 10),
                                      child: TextField(
                                        key: Key('amend-sale-${item.id}'),
                                        controller: saleControllers[item.id],
                                        keyboardType:
                                            const TextInputType.numberWithOptions(
                                              decimal: true,
                                            ),
                                        decoration: InputDecoration(
                                          labelText:
                                              'سعر بيع ${item.displayName} (${item.displayUnit}) — $selectedCurrency',
                                        ),
                                      ),
                                    ),
                                  )
                                  .toList(growable: false),
                            ),
                          ] else
                            const Text(
                              'تعذر تحميل أسعار البيع. أعد فتح الفاتورة قبل تعديلها.',
                            ),
                        ],
                      ),
                    ),
                  ),
                  const SizedBox(height: 14),
                  Row(
                    children: [
                      Expanded(
                        child: OutlinedButton(
                          onPressed: () => Navigator.pop(dialogContext, false),
                          child: const Text('إلغاء'),
                        ),
                      ),
                      const SizedBox(width: 10),
                      Expanded(
                        flex: 2,
                        child: FilledButton.icon(
                          onPressed: () => Navigator.pop(dialogContext, true),
                          icon: const Icon(Icons.save_outlined),
                          label: const Text('حفظ التعديل'),
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
    if (accepted == true) {
      final priceItems = <PurchaseAmendmentPriceInput>[];
      final salePriceItems = <PurchaseAmendmentSalePriceInput>[];
      for (final item in invoice.items) {
        final controller = priceControllers[item.id];
        if (controller == null || controller.text.trim().isEmpty) {
          continue;
        }
        final value = double.tryParse(controller.text.trim());
        final original = selectedCurrency == invoice.currency
            ? prices?.provisionalPrices[item.id]
            : null;
        if (value == null || value < 0) {
          _message('تحقق من قيمة السعر المحمي.');
          disposeDraftControllers();
          return;
        }
        if (value != original) {
          priceItems.add(
            PurchaseAmendmentPriceInput(itemId: item.id, unitPrice: value),
          );
        }
      }
      for (final item in invoice.items) {
        final controller = saleControllers[item.id];
        if (controller == null) continue;
        final draft = itemDrafts
            .where((value) => value.original.id == item.id)
            .firstOrNull;
        if (draft?.remove == true) continue;
        final text = controller.text.trim();
        final value = text.isEmpty ? null : double.tryParse(text);
        if (text.isNotEmpty &&
            (value == null || !value.isFinite || value < 0)) {
          _message('تحقق من قيمة سعر البيع.');
          disposeDraftControllers();
          return;
        }
        final selection = draft?.selection;
        final changedSelection =
            selection != null &&
            (selection.product.id != item.canonicalProductId ||
                selection.unit.id != item.canonicalUnitId);
        final original = availableSalePrices == null
            ? null
            : availableSalePrices[item.id];
        if (value != original ||
            (value != null &&
                (changedSelection || selectedCurrency != invoice.currency))) {
          salePriceItems.add(
            PurchaseAmendmentSalePriceInput(itemId: item.id, unitPrice: value),
          );
        }
      }
      final hasHeaderChange =
          supplier.text.trim() != invoice.supplierName ||
          supplierNumber.text.trim() != invoice.supplierInvoiceNumber ||
          supplierDate.text.trim() != invoice.supplierInvoiceDate ||
          notes.text.trim() != invoice.generalManagerNotes ||
          selectedCurrency != invoice.currency;
      final itemChanges = <PurchaseAmendmentItemChangeInput>[];
      try {
        for (final draft in itemDrafts) {
          final change = draft.toInput();
          if (change != null) itemChanges.add(change);
        }
        for (final draft in addedItemDrafts) {
          itemChanges.add(draft.toInput());
        }
      } on FormatException {
        _message('تحقق من الكمية وسعر البيع المقترحين لكل مادة.');
        disposeDraftControllers();
        return;
      }
      if (reason.text.trim().isEmpty ||
          (!hasHeaderChange &&
              priceItems.isEmpty &&
              salePriceItems.isEmpty &&
              itemChanges.isEmpty)) {
        _message('أدخل سبباً وتغييراً واحداً على الأقل.');
      } else {
        await _run(() async {
          final created = await _api.createAmendment(
            invoiceId: invoice.id,
            expectedRevision: invoice.revision,
            reason: reason.text,
            supplierName: supplier.text.trim() == invoice.supplierName
                ? null
                : supplier.text,
            supplierInvoiceNumber:
                supplierNumber.text.trim() == invoice.supplierInvoiceNumber
                ? null
                : supplierNumber.text,
            supplierInvoiceDate:
                supplierDate.text.trim() == invoice.supplierInvoiceDate
                ? null
                : supplierDate.text,
            generalManagerNotes:
                notes.text.trim() == invoice.generalManagerNotes
                ? null
                : notes.text,
            currency: selectedCurrency == invoice.currency
                ? null
                : selectedCurrency,
            priceItems: priceItems.isEmpty ? null : priceItems,
            salePriceItems: salePriceItems.isEmpty ? null : salePriceItems,
            itemChanges: itemChanges.isEmpty ? null : itemChanges,
            idempotencyKey: PurchaseInvoiceApiService.generateIdempotencyKey(),
          );
          if (created.amendmentRequiredApproverCount == 1 &&
              created.amendmentApprovalCount == 1 &&
              created.amendmentId.isNotEmpty) {
            await _api.decideAmendment(
              invoiceId: invoice.id,
              amendmentId: created.amendmentId,
              expectedRevision: invoice.revision,
              decision: 'apply',
              idempotencyKey:
                  PurchaseInvoiceApiService.generateIdempotencyKey(),
            );
          }
          return created;
        });
      }
    }
    disposeDraftControllers();
  }

  Future<void> _rejectAmendment(
    PurchaseInvoiceRead invoice,
    PurchaseInvoiceAmendment amendment,
  ) async {
    final reason = TextEditingController();
    final accepted = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('رفض طلب التعديل'),
        content: TextField(
          controller: reason,
          maxLines: 2,
          decoration: const InputDecoration(labelText: 'سبب الرفض *'),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(dialogContext, false),
            child: const Text('إلغاء'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(dialogContext, true),
            child: const Text('تأكيد الرفض'),
          ),
        ],
      ),
    );
    if (accepted == true && reason.text.trim().isNotEmpty) {
      await _decideAmendment(
        invoice,
        amendment,
        decision: 'reject',
        reason: reason.text,
      );
    } else if (accepted == true) {
      _message('سبب الرفض مطلوب.');
    }
    reason.dispose();
  }

  Future<void> _decideAmendment(
    PurchaseInvoiceRead invoice,
    PurchaseInvoiceAmendment amendment, {
    required String decision,
    String? reason,
  }) => _run(
    () => _api.decideAmendment(
      invoiceId: invoice.id,
      amendmentId: amendment.id,
      expectedRevision: invoice.revision,
      decision: decision,
      reason: reason,
      idempotencyKey: PurchaseInvoiceApiService.generateIdempotencyKey(),
    ),
  );

  Widget _timeline(PurchaseInvoiceRead invoice) {
    final fixture = widget.fixtureInvoice != null;
    if (fixture) {
      return _eventList(
        invoice.history.reversed
            .map(
              (event) => {
                'action': event.action,
                'message': event.message,
                'actor_name': event.actorName,
                'actor_role': event.actorRole,
                'created_at': event.timestamp,
              },
            )
            .toList(),
      );
    }
    return StreamBuilder<List<Map<String, dynamic>>>(
      stream: _service.watchEvents(invoice.id, invoice.receivingBranchId),
      builder: (context, snapshot) => _eventList(snapshot.data ?? const []),
    );
  }

  Widget _eventList(List<Map<String, dynamic>> events) => Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      _sectionTitle(icon: Icons.history_rounded, title: 'سجل الإجراءات'),
      const SizedBox(height: 8),
      if (events.isEmpty)
        const Card(
          child: Padding(
            padding: EdgeInsets.all(14),
            child: Text('لا توجد إجراءات مسجلة على هذه الفاتورة حتى الآن.'),
          ),
        )
      else
        Card(
          child: Padding(
            padding: const EdgeInsets.symmetric(vertical: 4),
            child: Column(
              children: [
                for (var index = 0; index < events.length; index++)
                  _eventTile(events[index], isLast: index == events.length - 1),
              ],
            ),
          ),
        ),
    ],
  );

  Widget _eventTile(Map<String, dynamic> event, {required bool isLast}) {
    final rawTime = event['created_at'] ?? event['timestamp'];
    final time = rawTime is Timestamp
        ? rawTime.toDate()
        : rawTime is DateTime
        ? rawTime
        : rawTime is String
        ? DateTime.tryParse(rawTime)
        : null;
    final action = event['action']?.toString() ?? '';
    final presentation = _eventPresentation(action);
    final actor = event['actor_name']?.toString().trim() ?? '';
    final role = _roleLabel(event['actor_role']?.toString() ?? '');
    final metadata = [
      if (actor.isNotEmpty) actor,
      if (role.isNotEmpty) role,
      if (time != null) DateFormat('yyyy/MM/dd HH:mm').format(time),
    ];
    return IntrinsicHeight(
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          SizedBox(
            width: 48,
            child: Column(
              children: [
                Container(
                  margin: const EdgeInsets.only(top: 13),
                  width: 30,
                  height: 30,
                  decoration: BoxDecoration(
                    color: presentation.color.withValues(alpha: 0.12),
                    shape: BoxShape.circle,
                  ),
                  child: Icon(
                    presentation.icon,
                    size: 17,
                    color: presentation.color,
                  ),
                ),
                if (!isLast)
                  Expanded(
                    child: Container(width: 1.5, color: AppTheme.dividerColor),
                  ),
              ],
            ),
          ),
          Expanded(
            child: Padding(
              padding: EdgeInsets.fromLTRB(4, 12, 14, isLast ? 14 : 12),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    _eventMessage(event),
                    style: const TextStyle(fontWeight: FontWeight.w700),
                  ),
                  if (metadata.isNotEmpty) ...[
                    const SizedBox(height: 4),
                    Text(
                      metadata.join(' • '),
                      style: const TextStyle(
                        color: AppTheme.textHint,
                        fontSize: 12,
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }

  _PurchaseEventPresentation _eventPresentation(String action) {
    return switch (action) {
      'purchase_invoice_created' => const _PurchaseEventPresentation(
        icon: Icons.add_task_rounded,
        color: AppTheme.primaryOlive,
      ),
      'purchase_receipt_confirmed' => const _PurchaseEventPresentation(
        icon: Icons.inventory_rounded,
        color: AppTheme.primaryOlive,
      ),
      'purchase_initial_prices_confirmed' ||
      'purchase_prices_confirmed' => const _PurchaseEventPresentation(
        icon: Icons.verified_rounded,
        color: AppTheme.successColor,
      ),
      'purchase_posted' || 'purchase_posted_with_review_override' =>
        const _PurchaseEventPresentation(
          icon: Icons.account_balance_rounded,
          color: AppTheme.successColor,
        ),
      'purchase_amendment_requested' => const _PurchaseEventPresentation(
        icon: Icons.edit_note_rounded,
        color: AppTheme.warningColor,
      ),
      'purchase_amendment_rejected' => const _PurchaseEventPresentation(
        icon: Icons.cancel_outlined,
        color: AppTheme.errorColor,
      ),
      'purchase_amendment_approved' ||
      'purchase_amendment_applied' => const _PurchaseEventPresentation(
        icon: Icons.fact_check_rounded,
        color: AppTheme.successColor,
      ),
      'purchase_material_clarification_requested' =>
        const _PurchaseEventPresentation(
          icon: Icons.help_outline_rounded,
          color: AppTheme.warningColor,
        ),
      'purchase_material_review_resumed' => const _PurchaseEventPresentation(
        icon: Icons.restart_alt_rounded,
        color: AppTheme.primaryOlive,
      ),
      'purchase_material_synchronized' ||
      'purchase_material_reconciled' => const _PurchaseEventPresentation(
        icon: Icons.link_rounded,
        color: AppTheme.successColor,
      ),
      _ => const _PurchaseEventPresentation(
        icon: Icons.history_rounded,
        color: AppTheme.textHint,
      ),
    };
  }

  String _eventMessage(Map<String, dynamic> event) {
    final action = event['action']?.toString() ?? '';
    final known = switch (action) {
      'purchase_invoice_created' =>
        'تم إنشاء فاتورة المشتريات وإرسالها إلى الفرع المستلم.',
      'purchase_receipt_confirmed' => 'أكد مدير الفرع الكميات المستلمة.',
      'purchase_initial_prices_confirmed' =>
        'تم تأكيد الأسعار الأولية بحسب الكميات المستلمة.',
      'purchase_prices_confirmed' =>
        'اعتمد المدير العام أسعار فاتورة المشتريات.',
      'purchase_posted' => 'تم ترحيل فاتورة المشتريات إلى النظام المحاسبي.',
      'purchase_posted_with_review_override' =>
        'تم ترحيل الفاتورة باستثناء مدقق مع بقاء مواد للمراجعة.',
      'purchase_amendment_requested' => 'تم إرسال طلب تعديل الفاتورة للموافقة.',
      'purchase_amendment_approved' =>
        'وافق أحد المشاركين المطلوبين على طلب التعديل.',
      'purchase_amendment_rejected' => 'رُفض طلب التعديل ولم تتغير الفاتورة.',
      'purchase_amendment_applied' => 'اكتملت الموافقات وطُبق تعديل الفاتورة.',
      'purchase_material_clarification_requested' =>
        'طلب المحاسب توضيح بيانات إحدى المواد.',
      'purchase_material_review_resumed' => 'أعيدت مادة إلى قائمة المراجعة.',
      'purchase_material_synchronized' => 'تم تأكيد مزامنة مادة محاسبيًا.',
      'purchase_material_reconciled' => 'تمت معالجة مادة في قائمة المراجعة.',
      _ => null,
    };
    if (known != null) return known;
    final message = event['message']?.toString().trim() ?? '';
    return _containsArabic(message)
        ? message
        : 'تم تسجيل إجراء على فاتورة المشتريات.';
  }

  bool _containsArabic(String value) =>
      RegExp(r'[\u0600-\u06FF]').hasMatch(value);

  String _roleLabel(String role) => switch (role.trim()) {
    'collector' => 'المدير العام',
    'manager' => 'مدير الفرع',
    'accountant' => 'المحاسب',
    'admin' => 'مدير النظام',
    _ => _containsArabic(role) ? role : '',
  };

  Future<void> _run(Future<Object?> Function() operation) async {
    setState(() => _submitting = true);
    try {
      await operation();
      await _refreshInvoice();
      if (mounted) _message('تم حفظ الإجراء بنجاح.');
    } catch (error) {
      if (mounted) _message(_operationErrorText(error));
    } finally {
      if (mounted) setState(() => _submitting = false);
    }
  }

  String _operationErrorText(Object error) {
    if (error is PurchaseInvoiceApiException) {
      return error.message;
    }
    if (error is FirebaseException) {
      return switch (error.code) {
        'permission-denied' => 'لا تملك صلاحية تنفيذ هذا الإجراء.',
        'unavailable' ||
        'deadline-exceeded' => 'تعذر الاتصال بالخدمة. حاول مرة أخرى.',
        _ => 'تعذر إتمام الإجراء الآن. حاول مرة أخرى.',
      };
    }
    final detail = error.toString().toLowerCase();
    if (detail.contains('permission') || detail.contains('forbidden')) {
      return 'لا تملك صلاحية تنفيذ هذا الإجراء.';
    }
    if (detail.contains('revision') || detail.contains('changed')) {
      return 'تغيرت الفاتورة أثناء العمل عليها. حدّث الصفحة ثم حاول مرة أخرى.';
    }
    if (detail.contains('duplicate')) {
      return 'توجد فاتورة مورد مطابقة مسجلة مسبقًا.';
    }
    if (detail.contains('network') || detail.contains('unavailable')) {
      return 'تعذر الاتصال بالخدمة. حاول مرة أخرى.';
    }
    return 'تعذر إتمام الإجراء الآن. حاول مرة أخرى.';
  }

  String _number(dynamic value) {
    final number = value is num ? value.toDouble() : null;
    if (number == null) return '-';
    return number == number.roundToDouble()
        ? number.toInt().toString()
        : number.toStringAsFixed(2);
  }

  void _message(String message) {
    ScaffoldMessenger.of(
      context,
    ).showSnackBar(SnackBar(content: Text(message)));
  }
}

class _AmendmentDialogSectionTitle extends StatelessWidget {
  final IconData icon;
  final String title;

  const _AmendmentDialogSectionTitle({required this.icon, required this.title});

  @override
  Widget build(BuildContext context) => Row(
    children: [
      Container(
        width: 30,
        height: 30,
        alignment: Alignment.center,
        decoration: BoxDecoration(
          color: AppTheme.oliveSurface,
          borderRadius: BorderRadius.circular(9),
        ),
        child: Icon(icon, color: AppTheme.primaryOlive, size: 17),
      ),
      const SizedBox(width: 8),
      Text(title, style: const TextStyle(fontWeight: FontWeight.w800)),
    ],
  );
}
