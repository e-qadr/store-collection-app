import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter/material.dart';
import 'package:intl/intl.dart' hide TextDirection;
import 'package:store_collection_app/models/enums.dart';
import 'package:store_collection_app/models/product_shortage_request.dart';
import 'package:store_collection_app/screens/purchase_invoices/purchase_catalog_picker.dart';
import 'package:store_collection_app/services/product_shortage_service.dart';
import 'package:store_collection_app/theme/app_theme.dart';

class ProductShortageScreen extends StatefulWidget {
  final UserRole role;
  final String? branchId;
  final String branchName;
  final Stream<List<ProductShortageRequest>>? requestsStream;
  final Future<void> Function(String)? onComplete;

  const ProductShortageScreen({
    super.key,
    required this.role,
    this.branchId,
    required this.branchName,
    this.requestsStream,
    this.onComplete,
  });

  @override
  State<ProductShortageScreen> createState() => _ProductShortageScreenState();
}

class _ProductShortageScreenState extends State<ProductShortageScreen> {
  late final ProductShortageService _service = ProductShortageService();
  late final Stream<List<ProductShortageRequest>> _requests =
      widget.requestsStream ??
      _service.watch(role: widget.role, branchId: widget.branchId);
  final Set<String> _processing = {};
  String _status = 'pending';
  String? _branch;
  String _search = '';

  bool get _manager => widget.role == UserRole.manager;
  bool get _collector => widget.role == UserRole.collector;

  @override
  Widget build(BuildContext context) => Directionality(
    textDirection: TextDirection.rtl,
    child: Scaffold(
      backgroundColor: AppTheme.surfaceColor,
      appBar: AppBar(title: const Text('نواقص المنتجات')),
      floatingActionButton: _manager && (widget.branchId?.isNotEmpty ?? false)
          ? FloatingActionButton.extended(
              key: const Key('new-product-shortage'),
              onPressed: _openNewRequest,
              icon: const Icon(Icons.add),
              label: const Text('طلب نواقص'),
            )
          : null,
      body: StreamBuilder<List<ProductShortageRequest>>(
        stream: _requests,
        builder: (context, snapshot) {
          if (snapshot.hasError) {
            return const Center(
              child: Text(
                'تعذر تحميل النواقص. تحقق من الاتصال والصلاحيات ثم حاول مجددًا.',
              ),
            );
          }
          if (!snapshot.hasData) {
            return const Center(child: CircularProgressIndicator());
          }
          final all = snapshot.data!;
          final branches = <String, String>{
            for (final item in all) item.branchId: item.branchName,
          };
          final filtered = all
              .where(
                (item) =>
                    (_status == 'all' || item.status == _status) &&
                    (_branch == null || item.branchId == _branch) &&
                    (_search.isEmpty ||
                        item.productName.toLowerCase().contains(
                          _search.toLowerCase(),
                        ) ||
                        item.branchName.toLowerCase().contains(
                          _search.toLowerCase(),
                        )),
              )
              .toList();
          return ListView(
            padding: const EdgeInsets.fromLTRB(20, 20, 20, 100),
            children: [
              Text(
                _collector
                    ? 'قائمة تجهيز نواقص الفروع'
                    : 'نواقص ${widget.branchName}',
                style: Theme.of(context).textTheme.titleLarge,
              ),
              const SizedBox(height: 6),
              Text(
                'بانتظار التجهيز: ${all.where((item) => !item.isCompleted).length}',
              ),
              const SizedBox(height: 14),
              TextField(
                key: const Key('shortage-search'),
                decoration: const InputDecoration(
                  prefixIcon: Icon(Icons.search),
                  labelText: 'البحث عن منتج أو فرع',
                ),
                onChanged: (value) => setState(() => _search = value.trim()),
              ),
              const SizedBox(height: 10),
              DropdownButtonFormField<String>(
                key: const Key('shortage-status-filter'),
                initialValue: _status,
                decoration: const InputDecoration(labelText: 'حالة الطلب'),
                items: const [
                  DropdownMenuItem(
                    value: 'pending',
                    child: Text('بانتظار التجهيز'),
                  ),
                  DropdownMenuItem(
                    value: 'completed',
                    child: Text('تم التجهيز'),
                  ),
                  DropdownMenuItem(value: 'all', child: Text('كل الطلبات')),
                ],
                onChanged: (value) =>
                    setState(() => _status = value ?? 'pending'),
              ),
              if (_collector && branches.isNotEmpty) ...[
                const SizedBox(height: 10),
                DropdownButtonFormField<String>(
                  key: const Key('shortage-branch-filter'),
                  initialValue: branches.containsKey(_branch) ? _branch : null,
                  decoration: const InputDecoration(labelText: 'الفرع'),
                  items: [
                    const DropdownMenuItem(
                      value: '',
                      child: Text('جميع الفروع'),
                    ),
                    ...branches.entries.map(
                      (entry) => DropdownMenuItem(
                        value: entry.key,
                        child: Text(entry.value),
                      ),
                    ),
                  ],
                  onChanged: (value) => setState(
                    () =>
                        _branch = value == null || value.isEmpty ? null : value,
                  ),
                ),
              ],
              const SizedBox(height: 16),
              if (filtered.isEmpty)
                const Padding(
                  padding: EdgeInsets.all(30),
                  child: Center(child: Text('لا توجد نواقص في هذا العرض.')),
                )
              else
                ...filtered.map(_requestCard),
            ],
          );
        },
      ),
    ),
  );

  Widget _requestCard(ProductShortageRequest item) => Card(
    child: CheckboxListTile(
      key: Key('shortage-${item.id}'),
      value: item.isCompleted,
      onChanged:
          !_collector || item.isCompleted || _processing.contains(item.id)
          ? null
          : (_) => _complete(item),
      title: Text(
        item.productName,
        style: const TextStyle(fontWeight: FontWeight.bold),
      ),
      subtitle: Text(
        [
          item.branchName,
          if (item.unitValue.isNotEmpty) 'الوحدة: ${item.unitValue}',
          if (item.createdByName.isNotEmpty) 'طلبه: ${item.createdByName}',
          if (item.createdAt != null)
            DateFormat('yyyy/MM/dd HH:mm').format(item.createdAt!),
          item.isCompleted
              ? 'تم التجهيز${item.completedByName.isEmpty ? '' : ' — ${item.completedByName}'}'
              : 'بانتظار التجهيز',
        ].join('\n'),
      ),
      isThreeLine: true,
      secondary: _processing.contains(item.id)
          ? const SizedBox(
              width: 20,
              height: 20,
              child: CircularProgressIndicator(strokeWidth: 2),
            )
          : Icon(
              item.isCompleted
                  ? Icons.check_circle
                  : Icons.inventory_2_outlined,
            ),
    ),
  );

  Future<void> _complete(ProductShortageRequest item) async {
    setState(() => _processing.add(item.id));
    try {
      await (widget.onComplete ?? _service.complete)(item.id);
      if (mounted) _message('تم تسجيل تجهيز المنتج.');
    } catch (_) {
      if (mounted) {
        _message(
          'تعذر تسجيل التجهيز. تحقق من الاتصال والصلاحية ثم حاول مجددًا.',
        );
      }
    } finally {
      if (mounted) setState(() => _processing.remove(item.id));
    }
  }

  Future<void> _openNewRequest() async {
    final branchId = widget.branchId?.trim() ?? '';
    if (branchId.isEmpty) return;
    try {
      final brand = await _service.branchBrand(branchId);
      if (!mounted) return;
      await Navigator.push(
        context,
        MaterialPageRoute(
          builder: (_) => _NewShortageScreen(
            branchId: branchId,
            brandId: brand,
            service: _service,
          ),
        ),
      );
    } catch (_) {
      if (mounted) {
        _message('تعذر تحميل كتالوج الفرع. تحقق من بيانات الفرع والاتصال.');
      }
    }
  }

  void _message(String value) => ScaffoldMessenger.of(
    context,
  ).showSnackBar(SnackBar(content: Text(value)));
}

class _NewShortageScreen extends StatefulWidget {
  final String branchId;
  final String brandId;
  final ProductShortageService service;
  const _NewShortageScreen({
    required this.branchId,
    required this.brandId,
    required this.service,
  });
  @override
  State<_NewShortageScreen> createState() => _NewShortageScreenState();
}

class _NewShortageScreenState extends State<_NewShortageScreen> {
  final List<CatalogSelection> _items = [];
  bool _saving = false;

  Future<void> _add() async {
    final item = await showPurchaseCatalogPicker(
      context,
      brandId: widget.brandId,
      title: 'اختيار منتج ناقص',
    );
    if (!mounted || item == null) return;
    if (_items.any(
      (old) => old.product.id == item.product.id && old.unit.id == item.unit.id,
    )) {
      _message('المنتج والوحدة مضافان بالفعل.');
      return;
    }
    if (_items.length >= ProductShortageService.maxItemsPerSubmission) {
      _message('يمكن إرسال خمسة منتجات كحد أقصى في كل مرة.');
      return;
    }
    setState(() => _items.add(item));
  }

  Future<void> _submit() async {
    if (_items.isEmpty) {
      _message('اختر منتجًا واحدًا على الأقل.');
      return;
    }
    setState(() => _saving = true);
    try {
      await widget.service.submit(
        branchId: widget.branchId,
        selections: _items,
      );
      if (!mounted) return;
      final messenger = ScaffoldMessenger.of(context);
      Navigator.pop(context);
      messenger.showSnackBar(
        const SnackBar(content: Text('تم إرسال النواقص إلى المدير العام.')),
      );
    } on FirebaseException catch (error) {
      if (mounted) {
        _message(
          error.code == 'permission-denied'
              ? 'تعذر إرسال الطلب. تحقق من تعيينك مديرًا للفرع وأن المنتجات من كتالوجه.'
              : 'تعذر إرسال الطلب. تحقق من الاتصال ثم حاول مجددًا.',
        );
      }
    } catch (_) {
      if (mounted) {
        _message(
          'تعذر إرسال الطلب. تحقق من بيانات الفرع والمنتجات ثم حاول مجددًا.',
        );
      }
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) => Directionality(
    textDirection: TextDirection.rtl,
    child: Scaffold(
      appBar: AppBar(title: const Text('طلب نواقص المنتجات')),
      body: ListView(
        padding: const EdgeInsets.all(20),
        children: [
          const Text(
            'اختر المنتجات الناقصة من كتالوج الفرع. سيظهر كل منتج كبند مستقل لدى المدير العام.',
          ),
          const SizedBox(height: 16),
          OutlinedButton.icon(
            onPressed: _saving ? null : _add,
            icon: const Icon(Icons.search),
            label: const Text('اختيار منتج'),
          ),
          const SizedBox(height: 10),
          ..._items.map(
            (item) => Card(
              child: ListTile(
                title: Text(item.product.name),
                subtitle: Text(item.unit.displayValue),
                trailing: IconButton(
                  onPressed: _saving
                      ? null
                      : () => setState(() => _items.remove(item)),
                  icon: const Icon(Icons.delete_outline),
                  tooltip: 'إزالة من الطلب',
                ),
              ),
            ),
          ),
          const SizedBox(height: 16),
          FilledButton.icon(
            onPressed: _saving ? null : _submit,
            icon: const Icon(Icons.send),
            label: Text(_saving ? 'جارٍ الإرسال...' : 'إرسال إلى المدير العام'),
          ),
        ],
      ),
    ),
  );

  void _message(String text) =>
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
}
