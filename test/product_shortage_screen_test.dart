import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:store_collection_app/models/enums.dart';
import 'package:store_collection_app/models/product_shortage_request.dart';
import 'package:store_collection_app/screens/branch_requests/branch_requests_hub.dart';
import 'package:store_collection_app/screens/branch_requests/product_shortage_screen.dart';

void main() {
  testWidgets(
    'branch request hub keeps the general requests and adds shortages',
    (tester) async {
      await tester.pumpWidget(
        const MaterialApp(
          home: BranchRequestsHub(
            role: UserRole.manager,
            branchId: 'branch-r',
            branchName: 'الفرع',
          ),
        ),
      );
      expect(
        find.byKey(const Key('open-general-branch-requests')),
        findsOneWidget,
      );
      expect(find.byKey(const Key('open-product-shortages')), findsOneWidget);

      await tester.pumpWidget(
        const MaterialApp(
          home: BranchRequestsHub(
            role: UserRole.accountant,
            branchName: 'جميع الفروع',
          ),
        ),
      );
      expect(
        find.byKey(const Key('open-general-branch-requests')),
        findsOneWidget,
      );
      expect(find.byKey(const Key('open-product-shortages')), findsNothing);
    },
  );

  testWidgets(
    'collector checks the requested product, while branch manager only views it',
    (tester) async {
      const pending = ProductShortageRequest(
        id: 'item-1',
        branchId: 'branch-r',
        branchName: 'فرع تريم',
        productName: 'عطر',
        unitValue: 'حبة',
        createdByName: 'مدير الفرع',
        status: 'pending',
      );
      final completed = <String>[];
      await tester.pumpWidget(
        MaterialApp(
          home: ProductShortageScreen(
            role: UserRole.collector,
            branchName: 'جميع الفروع',
            requestsStream: Stream.value([pending]),
            onComplete: (id) async => completed.add(id),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('عطر'), findsOneWidget);
      expect(find.textContaining('فرع تريم'), findsOneWidget);
      await tester.tap(find.byKey(const Key('shortage-item-1')));
      await tester.pumpAndSettle();
      expect(completed, ['item-1']);

      await tester.pumpWidget(
        MaterialApp(
          home: ProductShortageScreen(
            key: const Key('manager-view'),
            role: UserRole.manager,
            branchId: 'branch-r',
            branchName: 'فرع تريم',
            requestsStream: Stream.value([pending]),
            onComplete: (id) async => completed.add(id),
          ),
        ),
      );
      await tester.pumpAndSettle();
      final checkbox = tester.widget<CheckboxListTile>(
        find.byKey(const Key('shortage-item-1')),
      );
      expect(checkbox.onChanged, isNull);
      expect(find.byKey(const Key('new-product-shortage')), findsOneWidget);
      expect(completed, ['item-1']);
    },
  );

  testWidgets('completed items can be filtered and cannot be checked twice', (
    tester,
  ) async {
    const completedItem = ProductShortageRequest(
      id: 'item-2',
      branchId: 'branch-r',
      branchName: 'فرع تريم',
      productName: 'بخور',
      unitValue: 'علبة',
      createdByName: 'مدير الفرع',
      status: 'completed',
      completedByName: 'المدير العام',
    );
    await tester.pumpWidget(
      MaterialApp(
        home: ProductShortageScreen(
          role: UserRole.collector,
          branchName: 'جميع الفروع',
          requestsStream: Stream.value([completedItem]),
          onComplete: (_) async {},
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('بخور'), findsNothing);
    await tester.tap(find.byKey(const Key('shortage-status-filter')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('تم التجهيز').last);
    await tester.pumpAndSettle();
    expect(find.text('بخور'), findsOneWidget);
    expect(
      tester
          .widget<CheckboxListTile>(find.byKey(const Key('shortage-item-2')))
          .onChanged,
      isNull,
    );
  });
}
