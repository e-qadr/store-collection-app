import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:store_collection_app/models/enums.dart';
import 'package:store_collection_app/models/product_shortage_request.dart';
import 'package:store_collection_app/screens/purchase_invoices/purchase_catalog_picker.dart';

class ProductShortageService {
  static const maxItemsPerSubmission = 5;
  final FirebaseFirestore _firestore;
  final FirebaseAuth _auth;

  ProductShortageService({FirebaseFirestore? firestore, FirebaseAuth? auth})
    : _firestore = firestore ?? FirebaseFirestore.instance,
      _auth = auth ?? FirebaseAuth.instance;

  CollectionReference<Map<String, dynamic>> get _requests =>
      _firestore.collection('product_shortage_requests');

  Stream<List<ProductShortageRequest>> watch({
    required UserRole role,
    String? branchId,
  }) {
    Query<Map<String, dynamic>> query = _requests;
    if (role == UserRole.manager) {
      final id = branchId?.trim() ?? '';
      if (id.isEmpty) return Stream.value(const []);
      query = query.where('branch_id', isEqualTo: id);
    } else if (role != UserRole.collector) {
      return Stream.value(const []);
    }
    return query.snapshots().map((snapshot) {
      final requests = snapshot.docs
          .map((doc) => ProductShortageRequest.fromMap(doc.id, doc.data()))
          .toList();
      requests.sort(
        (a, b) => (b.createdAt ?? DateTime.fromMillisecondsSinceEpoch(0))
            .compareTo(a.createdAt ?? DateTime.fromMillisecondsSinceEpoch(0)),
      );
      return requests;
    });
  }

  Future<String> branchBrand(String branchId) async {
    final data = (await _firestore.collection('branches').doc(branchId).get())
        .data();
    final brand = data?['brand_id']?.toString().trim() ?? '';
    if (brand.isEmpty) throw StateError('العلامة التجارية للفرع غير مهيأة.');
    return brand;
  }

  Future<void> submit({
    required String branchId,
    required List<CatalogSelection> selections,
  }) async {
    if (selections.isEmpty || selections.length > maxItemsPerSubmission) {
      throw StateError('اختر من منتج إلى خمسة منتجات في كل طلب.');
    }
    final uid = _auth.currentUser?.uid;
    if (uid == null) throw StateError('يجب تسجيل الدخول أولًا.');
    final profile = (await _firestore.collection('users').doc(uid).get())
        .data();
    final branch = (await _firestore.collection('branches').doc(branchId).get())
        .data();
    final name = profile?['name']?.toString() ?? '';
    final branchName = branch?['name']?.toString() ?? '';
    final brandId = branch?['brand_id']?.toString().trim() ?? '';
    if (profile?['role'] != 'manager' ||
        profile?['branchId'] != branchId ||
        name.trim().isEmpty ||
        branchName.trim().isEmpty ||
        brandId.isEmpty) {
      throw StateError('تعذر التحقق من صلاحية مدير الفرع أو بيانات الفرع.');
    }
    final seen = <String>{};
    for (final selection in selections) {
      if (selection.product.brandId != brandId ||
          !seen.add('${selection.product.id}\u001f${selection.unit.id}')) {
        throw StateError('اختر منتجات الفرع دون تكرار المنتج والوحدة.');
      }
    }
    final productSnapshots = await Future.wait(
      selections.map(
        (selection) =>
            _firestore.collection('products').doc(selection.product.id).get(),
      ),
    );
    final batch = _firestore.batch();
    for (var index = 0; index < selections.length; index++) {
      final selection = selections[index];
      final product = productSnapshots[index].data();
      final rawUnits = product?['units'];
      if (product == null ||
          product['active'] != true ||
          product['brand_id'] != brandId ||
          rawUnits is! List) {
        throw StateError('أحد المنتجات لم يعد متاحًا في كتالوج الفرع.');
      }
      final matches = rawUnits
          .whereType<Map>()
          .where(
            (unit) =>
                unit['unit_id'] == selection.unit.id &&
                unit['display_value'] == selection.unit.displayValue,
          )
          .toList();
      if (matches.length != 1) {
        throw StateError('وحدة أحد المنتجات لم تعد متاحة.');
      }
      final ref = _requests.doc();
      batch.set(ref, {
        'id': ref.id,
        'branch_id': branchId,
        'branch_name': branchName,
        'brand_id': brandId,
        'product_id': selection.product.id,
        'product_name': product['name'],
        'unit_id': selection.unit.id,
        'unit_value': selection.unit.displayValue,
        'unit_snapshot': Map<String, dynamic>.from(matches.single),
        'status': 'pending',
        'created_by': uid,
        'created_by_name': name,
        'created_at': FieldValue.serverTimestamp(),
        'last_updated': FieldValue.serverTimestamp(),
      });
    }
    await batch.commit();
  }

  Future<void> complete(String requestId) async {
    final uid = _auth.currentUser?.uid;
    if (uid == null) throw StateError('يجب تسجيل الدخول أولًا.');
    final profile = (await _firestore.collection('users').doc(uid).get())
        .data();
    final name = profile?['name']?.toString() ?? '';
    if (profile?['role'] != 'collector' || name.trim().isEmpty) {
      throw StateError('إكمال النواقص متاح للمدير العام فقط.');
    }
    final ref = _requests.doc(requestId);
    await _firestore.runTransaction((transaction) async {
      final snapshot = await transaction.get(ref);
      if (!snapshot.exists || snapshot.data()?['status'] != 'pending') {
        throw StateError('تم إنجاز الطلب مسبقًا أو لم يعد متاحًا.');
      }
      transaction.update(ref, {
        'status': 'completed',
        'completed_by': uid,
        'completed_by_name': name,
        'completed_at': FieldValue.serverTimestamp(),
        'last_updated': FieldValue.serverTimestamp(),
      });
    });
  }
}
