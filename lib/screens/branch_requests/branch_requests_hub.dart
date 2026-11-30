import 'package:flutter/material.dart';
import 'package:store_collection_app/models/enums.dart';
import 'package:store_collection_app/screens/branch_requests/branch_requests_dashboard.dart';
import 'package:store_collection_app/screens/branch_requests/product_shortage_screen.dart';
import 'package:store_collection_app/theme/app_theme.dart';

class BranchRequestsHub extends StatelessWidget {
  final UserRole role;
  final String? branchId;
  final String branchName;

  const BranchRequestsHub({
    super.key,
    required this.role,
    this.branchId,
    required this.branchName,
  });

  @override
  Widget build(BuildContext context) => Directionality(
    textDirection: TextDirection.rtl,
    child: Scaffold(
      backgroundColor: AppTheme.surfaceColor,
      appBar: AppBar(title: const Text('طلبات الفروع')),
      body: ListView(
        padding: const EdgeInsets.all(20),
        children: [
          const Text(
            'اختر القسم',
            style: TextStyle(fontSize: 20, fontWeight: FontWeight.bold),
          ),
          const SizedBox(height: 16),
          Card(
            child: ListTile(
              key: const Key('open-general-branch-requests'),
              leading: const Icon(Icons.assignment_outlined),
              title: const Text('الطلبات والمهام'),
              subtitle: const Text('طلبات الفروع والمهام الإدارية والمتابعة'),
              trailing: const Icon(Icons.chevron_left),
              onTap: () => Navigator.push(
                context,
                MaterialPageRoute(
                  builder: (_) => BranchRequestsDashboard(
                    role: role,
                    branchId: branchId,
                    branchName: branchName,
                  ),
                ),
              ),
            ),
          ),
          if (role == UserRole.manager || role == UserRole.collector) ...[
            const SizedBox(height: 12),
            Card(
              child: ListTile(
                key: const Key('open-product-shortages'),
                leading: const Icon(Icons.inventory_2_outlined),
                title: const Text('نواقص المنتجات'),
                subtitle: const Text('طلب المنتجات الناقصة ومتابعة تجهيزها'),
                trailing: const Icon(Icons.chevron_left),
                onTap: () => Navigator.push(
                  context,
                  MaterialPageRoute(
                    builder: (_) => ProductShortageScreen(
                      role: role,
                      branchId: branchId,
                      branchName: branchName,
                    ),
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
