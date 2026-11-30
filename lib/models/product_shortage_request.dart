import 'package:cloud_firestore/cloud_firestore.dart';

/// One branch and one catalog selection; completed records remain available
/// to the requesting branch as an audit trail.
class ProductShortageRequest {
  final String id;
  final String branchId;
  final String branchName;
  final String productName;
  final String unitValue;
  final String createdByName;
  final String status;
  final DateTime? createdAt;
  final String completedByName;

  const ProductShortageRequest({
    required this.id,
    required this.branchId,
    required this.branchName,
    required this.productName,
    required this.unitValue,
    required this.createdByName,
    required this.status,
    this.createdAt,
    this.completedByName = '',
  });

  bool get isCompleted => status == 'completed';

  factory ProductShortageRequest.fromMap(String id, Map<String, dynamic> data) {
    final timestamp = data['created_at'];
    return ProductShortageRequest(
      id: id,
      branchId: data['branch_id']?.toString() ?? '',
      branchName: data['branch_name']?.toString() ?? '',
      productName: data['product_name']?.toString() ?? '',
      unitValue: data['unit_value']?.toString() ?? '',
      createdByName: data['created_by_name']?.toString() ?? '',
      status: data['status']?.toString() ?? '',
      createdAt: timestamp is Timestamp ? timestamp.toDate() : null,
      completedByName: data['completed_by_name']?.toString() ?? '',
    );
  }
}
