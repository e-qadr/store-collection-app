import 'dart:async';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:store_collection_app/models/enums.dart';
import 'package:store_collection_app/models/purchase_invoice_model.dart';
import 'package:store_collection_app/models/purchase_invoice_price_model.dart';
import 'package:store_collection_app/screens/purchase_invoices/product_review_queue_screen.dart';
import 'package:store_collection_app/screens/purchase_invoices/purchase_invoice_details_screen.dart';
import 'package:store_collection_app/screens/purchase_invoices/purchase_invoice_history_screen.dart';
import 'package:store_collection_app/screens/purchase_invoices/purchase_invoices_dashboard.dart';

PurchaseInvoiceRead fixtureInvoice({
  String status = 'pendingReceiverReview',
  int revision = 1,
  Map<String, double> salePrices = const {},
  bool salePricesAvailable = false,
}) => PurchaseInvoiceRead(
  id: 'purchase-1',
  salePrices: salePrices,
  salePricesAvailable: salePricesAvailable,
  data: {
    'schema_version': 1,
    'workflow_version': 1,
    'workflow_identity': 'purchase_invoice_v1',
    'status': status,
    'revision': revision,
    'purchase_number': 'PUR-1',
    'receiving_branch_id': 'branch-r',
    'receiving_branch_name': 'فرع الاستلام',
    'receiving_brand_id': 'brand-r',
    'branch_ids': ['branch-r'],
    'item_count': 1,
    'item_digest': 'a' * 64,
    'currency': 'YER',
    'created_by': 'collector',
    'created_by_name': 'المدير العام',
    'created_by_role': 'collector',
    'history': const [],
  },
  itemDocuments: [
    {
      'item_id': 'item-1',
      'line_number': 1,
      'source_type': 'unmatched',
      'original_material_name': 'مادة غير مطابقة',
      'original_group_text': '',
      'original_unit_text': 'حبة',
      'review_task_id': 'task-1',
      'review_status': 'pending_review',
      'ordered_quantity': 2,
      if (status != 'pendingReceiverReview') 'received_quantity': 2,
    },
  ],
);

void main() {
  test(
    'purchase detail errors distinguish missing, permission, and network',
    () {
      expect(
        purchaseInvoiceDetailLoadErrorText(
          FirebaseException(plugin: 'cloud_firestore', code: 'not-found'),
        ),
        'فاتورة المشتريات غير موجودة.',
      );
      expect(
        purchaseInvoiceDetailLoadErrorText(
          FirebaseException(
            plugin: 'cloud_firestore',
            code: 'permission-denied',
          ),
        ),
        'لا تملك صلاحية عرض فاتورة المشتريات هذه.',
      );
      expect(
        purchaseInvoiceDetailLoadErrorText(
          FirebaseException(plugin: 'cloud_firestore', code: 'unavailable'),
        ),
        'تعذر الاتصال بالخدمة. حاول لاحقًا.',
      );
    },
  );

  testWidgets(
    'purchase dashboards are Arabic RTL and expose role-specific controls',
    (tester) async {
      final invoice = fixtureInvoice(status: 'pendingPriceEntry', revision: 2);
      await tester.pumpWidget(
        MaterialApp(
          home: PurchaseInvoicesDashboard(
            role: UserRole.collector,
            branchName: 'جميع الفروع',
            invoiceStream: Stream.value([invoice]),
            showNotificationBell: false,
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('فواتير المشتريات'), findsOneWidget);
      expect(find.byKey(const Key('new-purchase-invoice')), findsOneWidget);
      expect(find.text('مهام تحتاج إجراءك'), findsOneWidget);
      expect(
        tester
            .widgetList<Directionality>(find.byType(Directionality))
            .any((widget) => widget.textDirection == TextDirection.rtl),
        isTrue,
      );

      await tester.pumpWidget(
        MaterialApp(
          home: PurchaseInvoicesDashboard(
            role: UserRole.manager,
            branchId: 'branch-r',
            branchName: 'فرع الاستلام',
            invoiceStream: Stream.value([invoice]),
            showNotificationBell: false,
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('new-purchase-invoice')), findsNothing);
    },
  );

  testWidgets(
    'purchase history searches authorized headers and shows a pending amendment without totals',
    (tester) async {
      final invoice = PurchaseInvoiceRead(
        id: 'history-1',
        data: {
          'schema_version': 1,
          'workflow_version': 1,
          'workflow_identity': 'purchase_invoice_v1',
          'status': 'pendingReceiverReview',
          'revision': 1,
          'purchase_number': 'PUR-0042',
          'receiving_branch_id': 'branch-r',
          'receiving_branch_name': 'فرع الاستلام',
          'receiving_brand_id': 'brand-r',
          'branch_ids': ['branch-r'],
          'item_count': 1,
          'item_digest': 'a' * 64,
          'currency': 'YER',
          'supplier_name': 'مورد تاريخ',
          'created_by': 'collector',
          'created_by_name': 'المدير العام',
          'created_by_role': 'collector',
          'created_at': DateTime(2026, 8, 25, 10),
          'last_updated': DateTime(2026, 8, 25, 11),
          'open_amendment_id': 'amendment-1',
          'open_amendment_status': 'pending',
          'history': const [],
        },
      );
      await tester.pumpWidget(
        MaterialApp(
          home: PurchaseInvoiceHistoryScreen(
            role: UserRole.manager,
            branchId: 'branch-r',
            branchName: 'فرع الاستلام',
            invoiceStream: Stream.value([invoice]),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(
        find.byKey(const Key('purchase-history-history-1')),
        findsOneWidget,
      );
      expect(
        find.byKey(const Key('purchase-history-amendments-filter')),
        findsOneWidget,
      );
      expect(find.textContaining('PUR-0042'), findsOneWidget);
      expect(find.textContaining('YER'), findsNothing);

      await tester.enterText(
        find.byKey(const Key('purchase-history-search')),
        'لا يطابق',
      );
      await tester.pump();
      expect(find.byKey(const Key('purchase-history-history-1')), findsNothing);
    },
  );

  testWidgets(
    'history retains the canonical document ID separately from the PUR number when opening details',
    (tester) async {
      final source = fixtureInvoice(status: 'pendingReceiverReview');
      final invoice = PurchaseInvoiceRead(
        id: 'firestore-document-id-42',
        data: {...source.data, 'purchase_number': 'PUR-0042'},
        itemDocuments: source.itemDocuments,
      );
      await tester.pumpWidget(
        MaterialApp(
          home: PurchaseInvoiceHistoryScreen(
            role: UserRole.collector,
            branchName: 'جميع الفروع',
            invoiceStream: Stream.value([invoice]),
            detailBuilder: (_, selected) =>
                Scaffold(body: Text('opened:${selected.documentId}')),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(invoice.documentId, 'firestore-document-id-42');
      expect(invoice.purchaseNumber, 'PUR-0042');
      await tester.tap(
        find.byKey(const Key('purchase-history-firestore-document-id-42')),
      );
      await tester.pumpAndSettle();
      expect(find.text('opened:firestore-document-id-42'), findsOneWidget);
      expect(find.text('opened:PUR-0042'), findsNothing);
    },
  );

  testWidgets('purchase history retains the selected receiving branch scope', (
    tester,
  ) async {
    final selected = PurchaseInvoiceRead(
      id: 'history-selected-branch',
      data: {...fixtureInvoice().data, 'receiving_branch_id': 'branch-r'},
    );
    final other = PurchaseInvoiceRead(
      id: 'history-other-branch',
      data: {...fixtureInvoice().data, 'receiving_branch_id': 'branch-other'},
    );
    await tester.pumpWidget(
      MaterialApp(
        home: PurchaseInvoiceHistoryScreen(
          role: UserRole.collector,
          branchId: 'branch-r',
          branchName: 'الفرع المختار',
          invoiceStream: Stream.value([selected, other]),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(
      find.byKey(const Key('purchase-history-history-selected-branch')),
      findsOneWidget,
    );
    expect(
      find.byKey(const Key('purchase-history-history-other-branch')),
      findsNothing,
    );
  });

  testWidgets('history live stream immediately exposes every Purchase status', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(800, 3000);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final stream = StreamController<List<PurchaseInvoiceRead>>();
    addTearDown(stream.close);
    final statuses = [
      'pendingReceiverReview',
      'pendingPriceEntry',
      'pendingAccountingEntry',
      'postedToAccounting',
    ];
    await tester.pumpWidget(
      MaterialApp(
        home: PurchaseInvoiceHistoryScreen(
          role: UserRole.collector,
          branchName: 'جميع الفروع',
          invoiceStream: stream.stream,
        ),
      ),
    );
    stream.add([
      for (final status in statuses)
        PurchaseInvoiceRead(
          id: 'history-$status',
          data: fixtureInvoice(status: status).data,
        ),
    ]);
    await tester.pumpAndSettle();
    for (final status in statuses) {
      final row = find.byKey(Key('purchase-history-history-$status'));
      expect(row, findsOneWidget);
    }
  });

  testWidgets(
    'manager details show quantities and review state but never protected prices',
    (tester) async {
      final invoice = fixtureInvoice(
        salePrices: {'item-1': 42},
        salePricesAvailable: true,
      );
      final prices = PurchaseInvoicePriceSnapshot.fromMap({
        'invoice_id': invoice.id,
        'invoice_revision': invoice.revision,
        'pricing_revision': 1,
        'pricing_state': 'confirmed',
        'item_count': 1,
        'item_digest': invoice.itemDigest,
        'currency': 'YER',
        'items': [
          {'item_id': 'item-1', 'unit_price': 77, 'line_total': 154},
        ],
        'invoice_total': 154,
        'accounting_reference': 'PRIVATE-REF',
        'locked': false,
      });
      await tester.pumpWidget(
        MaterialApp(
          home: PurchaseInvoiceDetailsScreen(
            invoiceId: invoice.id,
            role: UserRole.manager,
            branchId: 'branch-r',
            fixtureInvoice: invoice,
            fixturePrices: prices,
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('مادة غير مطابقة'), findsOneWidget);
      expect(find.text('بانتظار مراجعة المحاسب'), findsOneWidget);
      expect(find.byKey(const Key('confirm-purchase-receipt')), findsOneWidget);
      expect(find.textContaining('77'), findsNothing);
      expect(find.text('42 YER'), findsOneWidget);
      expect(find.text('سعر البيع'), findsOneWidget);
      expect(find.textContaining('PRIVATE-REF'), findsNothing);
      expect(find.byKey(const Key('protected-price-item-1')), findsNothing);
    },
  );

  testWidgets(
    'receiving manager can request a controlled amendment in every pre-final stage',
    (tester) async {
      for (final status in const [
        'pendingReceiverReview',
        'pendingPriceEntry',
        'pendingAccountingEntry',
      ]) {
        final invoice = fixtureInvoice(status: status);
        await tester.pumpWidget(
          MaterialApp(
            home: PurchaseInvoiceDetailsScreen(
              invoiceId: invoice.id,
              role: UserRole.manager,
              branchId: 'branch-r',
              fixtureInvoice: invoice,
            ),
          ),
        );
        await tester.pumpAndSettle();
        expect(
          find.byKey(const Key('request-purchase-amendment')),
          findsOneWidget,
          reason: status,
        );
      }
    },
  );

  testWidgets(
    'manager amendment editor offers sale prices without purchase costs',
    (tester) async {
      final invoice = fixtureInvoice(
        salePrices: {'item-1': 42},
        salePricesAvailable: true,
      );
      await tester.pumpWidget(
        MaterialApp(
          home: PurchaseInvoiceDetailsScreen(
            invoiceId: invoice.id,
            role: UserRole.manager,
            branchId: 'branch-r',
            fixtureInvoice: invoice,
          ),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('request-purchase-amendment')));
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.text('تعديل أسعار البيع'));
      await tester.tap(find.text('تعديل أسعار البيع'));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('amend-sale-item-1')), findsOneWidget);
      expect(find.text('تعديل الأسعار المحمية'), findsNothing);
      expect(
        tester
            .widget<TextField>(find.byKey(const Key('amend-sale-item-1')))
            .controller
            ?.text,
        '42.0',
      );
    },
  );

  testWidgets('accountant completes missing initial prices before posting', (
    tester,
  ) async {
    final invoice = fixtureInvoice(
      status: 'pendingAccountingEntry',
      revision: 2,
    );
    final prices = PurchaseInvoicePriceSnapshot.fromMap({
      'invoice_id': invoice.id,
      'invoice_revision': invoice.revision,
      'pricing_revision': 0,
      'pricing_state': 'provisional',
      'item_count': 1,
      'item_digest': invoice.itemDigest,
      'currency': 'YER',
      'provisional_items': const [],
      'locked': false,
    });
    await tester.pumpWidget(
      MaterialApp(
        home: PurchaseInvoiceDetailsScreen(
          invoiceId: invoice.id,
          role: UserRole.accountant,
          fixtureInvoice: invoice,
          fixturePrices: prices,
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('confirm-purchase-prices')), findsOneWidget);
    expect(find.byKey(const Key('post-purchase-accounting')), findsNothing);
  });

  testWidgets(
    'authorized details may merge a matched protected price snapshot',
    (tester) async {
      final invoice = fixtureInvoice(
        status: 'pendingAccountingEntry',
        revision: 3,
      );
      final prices = PurchaseInvoicePriceSnapshot.fromMap({
        'invoice_id': invoice.id,
        'invoice_revision': invoice.revision,
        'pricing_revision': 1,
        'pricing_state': 'confirmed',
        'item_count': 1,
        'item_digest': invoice.itemDigest,
        'currency': 'YER',
        'items': [
          {'item_id': 'item-1', 'unit_price': 77, 'line_total': 154},
        ],
        'invoice_total': 154,
        'locked': false,
      });
      await tester.pumpWidget(
        MaterialApp(
          home: PurchaseInvoiceDetailsScreen(
            invoiceId: invoice.id,
            role: UserRole.accountant,
            fixtureInvoice: invoice,
            fixturePrices: prices,
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('protected-price-item-1')), findsOneWidget);
      expect(find.byKey(const Key('post-purchase-accounting')), findsOneWidget);
    },
  );

  testWidgets('authorized details reject a stale protected price snapshot', (
    tester,
  ) async {
    final invoice = fixtureInvoice(
      status: 'pendingAccountingEntry',
      revision: 3,
    );
    final stalePrices = PurchaseInvoicePriceSnapshot.fromMap({
      'invoice_id': invoice.id,
      'invoice_revision': invoice.revision - 1,
      'pricing_revision': 1,
      'pricing_state': 'confirmed',
      'item_count': 1,
      'item_digest': 'b' * 64,
      'currency': 'YER',
      'items': [
        {'item_id': 'item-1', 'unit_price': 77, 'line_total': 154},
      ],
      'invoice_total': 154,
      'locked': false,
    });
    await tester.pumpWidget(
      MaterialApp(
        home: PurchaseInvoiceDetailsScreen(
          invoiceId: invoice.id,
          role: UserRole.accountant,
          fixtureInvoice: invoice,
          fixturePrices: stalePrices,
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('protected-price-item-1')), findsNothing);
    expect(find.textContaining('77'), findsNothing);
  });

  testWidgets('accountant review queue clearly labels clarification requests', (
    tester,
  ) async {
    final task = ProductReviewTask(
      id: 'task-1',
      invoiceId: 'purchase-1',
      itemId: 'item-1',
      brandId: 'brand-r',
      receivingBranchId: 'branch-r',
      status: 'clarification_requested',
      revision: 2,
      originalMaterialName: 'مادة أصلية',
      originalGroupText: '',
      originalUnitText: 'حبة',
    );
    await tester.pumpWidget(
      MaterialApp(
        home: ProductReviewQueueScreen(taskStream: Stream.value([task])),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.textContaining('توضيح'), findsWidgets);
    expect(find.text('إعادة للمراجعة'), findsOneWidget);
  });
}
