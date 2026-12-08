import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:store_collection_app/widgets/administration_expense_badge.dart';

void main() {
  testWidgets('identifies the funding source in the list and details', (
    tester,
  ) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: Directionality(
          textDirection: TextDirection.rtl,
          child: Column(
            children: [
              AdministrationExpenseBadge(compact: true),
              AdministrationExpenseBadge(),
            ],
          ),
        ),
      ),
    );
    expect(find.text('مصروف من أموال الإدارة'), findsNWidgets(2));
    expect(find.text('أنشأته الإدارة ودفعته لصالح هذا الفرع.'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}
