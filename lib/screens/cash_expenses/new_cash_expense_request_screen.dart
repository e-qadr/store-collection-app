import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:file_picker/file_picker.dart';
import 'package:store_collection_app/services/cash_expense_service.dart';
import 'package:store_collection_app/theme/app_theme.dart';
import 'package:store_collection_app/widgets/collection_amount_input_formatter.dart';
import 'package:store_collection_app/widgets/invoice_attachment_source_picker.dart';

class NewCashExpenseRequestScreen extends StatefulWidget {
  final String branchId;
  final String branchName;
  final bool administrationFunded;

  const NewCashExpenseRequestScreen({
    super.key,
    required this.branchId,
    required this.branchName,
    this.administrationFunded = false,
  });

  @override
  State<NewCashExpenseRequestScreen> createState() =>
      _NewCashExpenseRequestScreenState();
}

class _NewCashExpenseRequestScreenState
    extends State<NewCashExpenseRequestScreen> {
  final _service = CashExpenseService();
  final _titleController = TextEditingController();
  final _descriptionController = TextEditingController();
  final _amountController = TextEditingController();
  final _notesController = TextEditingController();
  String _currency = 'YER';
  DateTime _expenseDate = DateTime.now();

  bool _isSaving = false;
  PlatformFile? _invoiceFile;

  @override
  void dispose() {
    _titleController.dispose();
    _descriptionController.dispose();
    _amountController.dispose();
    _notesController.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    final amount = _parseNumber(_amountController.text);
    if (_titleController.text.trim().isEmpty || amount <= 0) {
      _showSnack('أدخل عنوان المصروف والمبلغ بشكل صحيح');
      return;
    }

    setState(() => _isSaving = true);
    try {
      await _service.createRequest(
        branchId: widget.branchId,
        branchName: widget.branchName,
        title: _titleController.text,
        description: _descriptionController.text,
        amount: amount,
        currency: _currency,
        expenseDate: _expenseDate,
        notes: _notesController.text,
        invoiceFileBytes: _invoiceFile?.bytes,
        invoiceFileName: _invoiceFile?.name,
      );
      if (!mounted) return;
      _showSnack(
        widget.administrationFunded
            ? 'تم إرسال سند صرف الإدارة إلى المحاسب'
            : 'تم إنشاء طلب الصرف النقدي',
      );
      Navigator.pop(context);
    } catch (e) {
      if (!mounted) return;
      _showSnack(
        'تعذر حفظ الطلب: ${e.toString().replaceFirst('Exception: ', '')}',
      );
    } finally {
      if (mounted) setState(() => _isSaving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Directionality(
      textDirection: TextDirection.rtl,
      child: Scaffold(
        backgroundColor: AppTheme.surfaceColor,
        appBar: AppBar(
          title: const Text('سند صرف جديد'),
          backgroundColor: AppTheme.managerColor,
        ),
        bottomNavigationBar: SafeArea(
          minimum: const EdgeInsets.fromLTRB(20, 10, 20, 16),
          child: ElevatedButton.icon(
            onPressed: _isSaving ? null : _save,
            icon: _isSaving
                ? const SizedBox(
                    width: 18,
                    height: 18,
                    child: CircularProgressIndicator(
                      strokeWidth: 2,
                      color: Colors.white,
                    ),
                  )
                : const Icon(Icons.send_rounded),
            label: Text(
              _isSaving
                  ? 'جارٍ إرسال السند...'
                  : widget.administrationFunded
                  ? 'إرسال للمحاسب'
                  : 'إرسال للمراجعة',
            ),
            style: ElevatedButton.styleFrom(
              backgroundColor: AppTheme.managerColor,
            ),
          ),
        ),
        body: SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(20, 20, 20, 28),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              _introCard(),
              const SizedBox(height: 16),
              _branchSummary(),
              const SizedBox(height: 20),
              _formSection(
                icon: Icons.receipt_long_rounded,
                title: 'بيانات المصروف',
                subtitle: 'أدخل المعلومات الأساسية للسند.',
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    _requiredLabel('عنوان المصروف'),
                    const SizedBox(height: 7),
                    TextField(
                      controller: _titleController,
                      decoration: const InputDecoration(
                        hintText: 'مثال: صيانة، نقل، أدوات تشغيل',
                        prefixIcon: Icon(Icons.receipt_long_rounded),
                      ),
                    ),
                    const SizedBox(height: 14),
                    _fieldLabel('تاريخ السند'),
                    const SizedBox(height: 7),
                    OutlinedButton.icon(
                      onPressed: _isSaving ? null : _pickExpenseDate,
                      icon: const Icon(Icons.calendar_today_rounded),
                      label: Align(
                        alignment: AlignmentDirectional.centerStart,
                        child: Text(_formatDate(_expenseDate)),
                      ),
                    ),
                    const SizedBox(height: 14),
                    _fieldLabel('تفاصيل المصروف'),
                    const SizedBox(height: 7),
                    TextField(
                      controller: _descriptionController,
                      maxLines: 3,
                      decoration: const InputDecoration(
                        hintText: 'اشرح المصروف باختصار (اختياري)',
                        prefixIcon: Icon(Icons.description_rounded),
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 16),
              _formSection(
                icon: Icons.payments_rounded,
                title: 'المبلغ',
                subtitle: 'راجع القيمة والعملة قبل الإرسال.',
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    _requiredLabel(
                      widget.administrationFunded
                          ? 'مبلغ المصروف'
                          : 'المبلغ المطلوب',
                    ),
                    const SizedBox(height: 7),
                    Row(
                      children: [
                        Expanded(
                          flex: 2,
                          child: TextField(
                            controller: _amountController,
                            keyboardType: const TextInputType.numberWithOptions(
                              decimal: true,
                            ),
                            inputFormatters: [
                              FilteringTextInputFormatter.allow(
                                RegExp(r'[\d.]'),
                              ),
                              ThousandsSeparatorInputFormatter(),
                            ],
                            decoration: const InputDecoration(
                              hintText: '0',
                              prefixIcon: Icon(Icons.payments_rounded),
                            ),
                          ),
                        ),
                        const SizedBox(width: 12),
                        Expanded(
                          child: DropdownButtonFormField<String>(
                            initialValue: _currency,
                            isExpanded: true,
                            decoration: const InputDecoration(
                              labelText: 'العملة',
                              prefixIcon: Icon(Icons.toll_rounded),
                            ),
                            items: const [
                              DropdownMenuItem(
                                value: 'YER',
                                child: Text('يمني (YER)'),
                              ),
                              DropdownMenuItem(
                                value: 'USD',
                                child: Text('دولار (USD)'),
                              ),
                              DropdownMenuItem(
                                value: 'SAR',
                                child: Text('ريال سعودي (SAR)'),
                              ),
                            ],
                            onChanged: _isSaving
                                ? null
                                : (value) => setState(
                                    () => _currency = value ?? 'YER',
                                  ),
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 16),
              _formSection(
                icon: Icons.note_alt_rounded,
                title: 'معلومات إضافية',
                subtitle: 'يمكن إضافتها الآن أو عند المتابعة حسب حالة السند.',
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    _fieldLabel(
                      widget.administrationFunded
                          ? 'ملاحظات المدير العام'
                          : 'ملاحظات مدير الفرع',
                    ),
                    const SizedBox(height: 7),
                    TextField(
                      controller: _notesController,
                      maxLines: 3,
                      decoration: const InputDecoration(
                        hintText: 'أي ملاحظات تساعد في مراجعة الطلب (اختياري)',
                        prefixIcon: Icon(Icons.notes_rounded),
                      ),
                    ),
                    const SizedBox(height: 14),
                    _optionalInvoiceAttachment(),
                  ],
                ),
              ),
              const SizedBox(height: 12),
              Text(
                widget.administrationFunded
                    ? 'السند من أموال الإدارة وسيصل مباشرة إلى المحاسب لإدخاله في حسابات الفرع.'
                    : 'بعد الإرسال سيصل السند إلى المدير العام للمراجعة.',
                textAlign: TextAlign.center,
                style: const TextStyle(
                  color: AppTheme.textSecondary,
                  height: 1.45,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _branchSummary() {
    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: AppTheme.managerColor.withValues(alpha: 0.08),
        borderRadius: BorderRadius.circular(16),
        border: Border.all(
          color: AppTheme.managerColor.withValues(alpha: 0.14),
        ),
      ),
      child: Row(
        children: [
          const Icon(Icons.storefront_rounded, color: AppTheme.managerColor),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text(
                  'سيُسجل الطلب لهذا الفرع',
                  style: TextStyle(color: AppTheme.textSecondary, fontSize: 12),
                ),
                const SizedBox(height: 3),
                Text(
                  widget.branchName,
                  style: const TextStyle(
                    fontWeight: FontWeight.bold,
                    color: AppTheme.textPrimary,
                    fontSize: 16,
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _introCard() {
    return Container(
      padding: const EdgeInsets.all(18),
      decoration: BoxDecoration(
        gradient: const LinearGradient(
          colors: AppTheme.managerGradient,
          begin: AlignmentDirectional.topStart,
          end: AlignmentDirectional.bottomEnd,
        ),
        borderRadius: BorderRadius.circular(20),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Icon(Icons.edit_note_rounded, color: Colors.white, size: 30),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  'أنشئ سند الصرف في خطوات بسيطة',
                  style: TextStyle(
                    color: Colors.white,
                    fontWeight: FontWeight.bold,
                    fontSize: 17,
                  ),
                ),
                SizedBox(height: 5),
                Text(
                  widget.administrationFunded
                      ? 'سند من أموال الإدارة يرسل مباشرة إلى المحاسب.'
                      : 'أدخل المصروف والمبلغ، ثم أرسله للمراجعة والاعتماد.',
                  style: const TextStyle(color: Colors.white70, height: 1.45),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _formSection({
    required IconData icon,
    required String title,
    required String subtitle,
    required Widget child,
  }) {
    return Container(
      padding: const EdgeInsets.all(16),
      decoration: AppTheme.cardShadow(radius: 18),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Container(
                width: 38,
                height: 38,
                decoration: BoxDecoration(
                  color: AppTheme.managerColor.withValues(alpha: 0.1),
                  borderRadius: BorderRadius.circular(12),
                ),
                child: Icon(icon, color: AppTheme.managerColor, size: 20),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      title,
                      style: const TextStyle(
                        fontWeight: FontWeight.bold,
                        fontSize: 16,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      subtitle,
                      style: const TextStyle(
                        color: AppTheme.textSecondary,
                        fontSize: 12,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: 16),
          child,
        ],
      ),
    );
  }

  Widget _requiredLabel(String label) => RichText(
    text: TextSpan(
      style: const TextStyle(
        color: AppTheme.textPrimary,
        fontWeight: FontWeight.bold,
      ),
      children: [
        TextSpan(text: label),
        const TextSpan(
          text: '  *',
          style: TextStyle(color: AppTheme.errorColor),
        ),
      ],
    ),
  );

  Widget _fieldLabel(String label) => Text(
    label,
    style: const TextStyle(
      color: AppTheme.textPrimary,
      fontWeight: FontWeight.bold,
    ),
  );

  Widget _optionalInvoiceAttachment() {
    final file = _invoiceFile;
    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: AppTheme.surfaceColor,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: AppTheme.dividerColor),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Icon(
                file == null
                    ? Icons.upload_file_rounded
                    : Icons.attach_file_rounded,
                color: file == null
                    ? AppTheme.textSecondary
                    : AppTheme.managerColor,
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Text(
                      'فاتورة أو سند المصروف',
                      style: TextStyle(
                        color: AppTheme.textPrimary,
                        fontWeight: FontWeight.bold,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      file == null
                          ? 'اختياري الآن؛ بعد اعتماد المدير العام ستؤكد إرفاقه أو عدم وجوده.'
                          : file.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        color: AppTheme.textSecondary,
                        fontSize: 12,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: 10),
          Row(
            children: [
              Expanded(
                child: OutlinedButton.icon(
                  onPressed: _isSaving ? null : _pickInvoiceFile,
                  icon: const Icon(Icons.attach_file_rounded),
                  label: Text(file == null ? 'إرفاق ملف' : 'تغيير الملف'),
                ),
              ),
              if (file != null) ...[
                const SizedBox(width: 8),
                IconButton(
                  tooltip: 'إزالة الملف',
                  onPressed: _isSaving
                      ? null
                      : () => setState(() => _invoiceFile = null),
                  icon: const Icon(Icons.close_rounded),
                ),
              ],
            ],
          ),
        ],
      ),
    );
  }

  Future<void> _pickInvoiceFile() async {
    try {
      final file = await InvoiceAttachmentSourcePicker.pick(context);
      if (!mounted || file == null) return;
      setState(() => _invoiceFile = file);
    } catch (error) {
      if (mounted) _showSnack(error.toString().replaceFirst('Exception: ', ''));
    }
  }

  Future<void> _pickExpenseDate() async {
    final selected = await showDatePicker(
      context: context,
      initialDate: _expenseDate,
      firstDate: DateTime(2020),
      lastDate: DateTime.now().add(const Duration(days: 365)),
    );
    if (selected != null) setState(() => _expenseDate = selected);
  }

  String _formatDate(DateTime value) =>
      '${value.year}/${value.month.toString().padLeft(2, '0')}/${value.day.toString().padLeft(2, '0')}';

  double _parseNumber(String value) {
    return double.tryParse(value.trim().replaceAll(',', '')) ?? 0;
  }

  void _showSnack(String message) {
    ScaffoldMessenger.of(
      context,
    ).showSnackBar(SnackBar(content: Text(message)));
  }
}
