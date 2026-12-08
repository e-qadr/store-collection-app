import 'package:flutter/material.dart';

/// The same release notes can be shown for the installed or upcoming version.
class ReleaseNotesView extends StatelessWidget {
  const ReleaseNotesView({
    required this.notes,
    this.title = 'ما الجديد',
    super.key,
  });

  final String notes;
  final String title;

  @override
  Widget build(BuildContext context) {
    final text = notes.trim();
    if (text.isEmpty) return const SizedBox.shrink();
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(title, style: const TextStyle(fontWeight: FontWeight.bold)),
        const SizedBox(height: 6),
        Text(text, textAlign: TextAlign.start),
      ],
    );
  }
}
