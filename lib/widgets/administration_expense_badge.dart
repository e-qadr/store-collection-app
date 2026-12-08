import 'package:flutter/material.dart';

/// Identifies expenses actually funded and created by the administration.
class AdministrationExpenseBadge extends StatelessWidget {
  const AdministrationExpenseBadge({this.compact = false, super.key});

  final bool compact;
  static const _accent = Color(0xFF654D87);

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: EdgeInsets.symmetric(
        horizontal: compact ? 10 : 14,
        vertical: compact ? 7 : 12,
      ),
      decoration: BoxDecoration(
        color: const Color(0xFFF3EFF9),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: _accent.withValues(alpha: 0.35)),
      ),
      child: Row(
        mainAxisSize: compact ? MainAxisSize.min : MainAxisSize.max,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(
            Icons.account_balance_wallet_rounded,
            color: _accent,
            size: compact ? 18 : 23,
          ),
          const SizedBox(width: 8),
          Flexible(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text(
                  'مصروف من أموال الإدارة',
                  style: TextStyle(color: _accent, fontWeight: FontWeight.bold),
                ),
                if (!compact) ...[
                  const SizedBox(height: 3),
                  const Text(
                    'أنشأته الإدارة ودفعته لصالح هذا الفرع.',
                    style: TextStyle(color: _accent, height: 1.35),
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }
}
