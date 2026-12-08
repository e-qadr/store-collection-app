import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:store_collection_app/widgets/release_notes_view.dart';

void main() {
  testWidgets('shows a multiline description of the upcoming release', (
    tester,
  ) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: Scaffold(
          body: ReleaseNotesView(notes: '• أول تعديل\n• تعديل آخر'),
        ),
      ),
    );
    expect(find.text('ما الجديد'), findsOneWidget);
    expect(find.text('• أول تعديل\n• تعديل آخر'), findsOneWidget);
  });

  testWidgets('does not show a heading for empty release notes', (
    tester,
  ) async {
    await tester.pumpWidget(
      const MaterialApp(home: ReleaseNotesView(notes: '  ')),
    );
    expect(find.text('ما الجديد'), findsNothing);
  });
}
