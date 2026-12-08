import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:store_collection_app/models/branch_request_model.dart';
import 'package:store_collection_app/utils/archive_workflow.dart';

class NotificationService {
  final FirebaseFirestore _firestore = FirebaseFirestore.instance;

  static const transactionsModule = 'transactions';
  static const consumableRequestsModule = 'consumable_requests';
  static const cashExpenseRequestsModule = 'cash_expense_requests';
  static const branchRequestsModule = 'branch_requests';
  static const interBranchInvoicesModule = 'inter_branch_invoices';
  static const purchaseInvoicesModule = 'purchase_invoices';

  static const int notificationPageSize = 50;

  Stream<QuerySnapshot<Map<String, dynamic>>> getCurrentUserNotifications({
    int limit = notificationPageSize,
  }) {
    final uid = FirebaseAuth.instance.currentUser?.uid;
    if (uid == null) return const Stream.empty();
    return _firestore
        .collection('notifications')
        .where('recipient_id', isEqualTo: uid)
        .orderBy('created_at', descending: true)
        .limit(limit)
        .snapshots();
  }

  /// Open tasks use a dedicated query rather than sharing the inbox page.
  /// A task must not disappear merely because it is older than the first
  /// notification page.
  Stream<QuerySnapshot<Map<String, dynamic>>> getCurrentUserOpenTasks() {
    final uid = FirebaseAuth.instance.currentUser?.uid;
    if (uid == null) return const Stream.empty();
    return _firestore
        .collection('notifications')
        .where('recipient_id', isEqualTo: uid)
        .where('requires_action', isEqualTo: true)
        .where('task_status', isEqualTo: 'open')
        .orderBy('created_at', descending: true)
        .snapshots();
  }

  Future<void> markAsRead(String notificationId) {
    return _firestore.collection('notifications').doc(notificationId).update({
      'is_read': true,
      'read_at': FieldValue.serverTimestamp(),
    });
  }

  Future<void> markAllAsRead() async {
    final uid = FirebaseAuth.instance.currentUser?.uid;
    if (uid == null) return;

    final snapshot = await _firestore
        .collection('notifications')
        .where('recipient_id', isEqualTo: uid)
        .get();
    final unread = snapshot.docs.where((doc) => doc.data()['is_read'] != true);
    // Firestore batches accept at most 500 writes. Keep a margin so an inbox
    // with many legacy notifications can always be marked read safely.
    final documents = unread.toList(growable: false);
    for (var offset = 0; offset < documents.length; offset += 400) {
      final batch = _firestore.batch();
      for (final doc in documents.skip(offset).take(400)) {
        batch.update(doc.reference, {
          'is_read': true,
          'read_at': FieldValue.serverTimestamp(),
        });
      }
      await batch.commit();
    }
  }

  Future<void> notifyForNewTransaction({
    required String transactionId,
    required Map<String, dynamic> transactionData,
  }) async {
    final branchId = _string(transactionData, 'branchId');
    final transactionNumber = _referenceNumber(
      transactionData,
      keys: const ['transaction_number'],
      fallbackPrefix: 'TR',
      fallbackId: transactionId,
    );

    await _send(
      recipients: await _branchManagers(branchId),
      module: transactionsModule,
      entityCollection: 'transactions',
      entityId: transactionId,
      branchId: branchId,
      referenceNumber: transactionNumber,
      notificationType: 'transaction_created',
      title: 'سند جديد بانتظار الاعتماد',
      message: 'تم إنشاء السند رقم $transactionNumber في فرعك.',
      extraData: {
        'transaction_id': transactionId,
        'transaction_number': transactionNumber,
      },
    );
  }

  Future<void> notifyCollectionVoucherReserved({
    required String transactionId,
    required Map<String, dynamic> transactionData,
  }) async {
    final branchId = _string(transactionData, 'branchId');
    final number = _referenceNumber(
      transactionData,
      keys: const ['transaction_number'],
      fallbackPrefix: 'TR',
      fallbackId: transactionId,
    );
    await _send(
      recipients: {
        ...await _branchManagers(branchId),
        ...await _usersByRole('collector'),
      },
      module: transactionsModule,
      entityCollection: 'transactions',
      entityId: transactionId,
      branchId: branchId,
      referenceNumber: number,
      notificationType: 'collection_voucher_reserved',
      title: 'سند تحصيل مراجع بانتظار التحصيل',
      message: 'حجز المحاسب السند رقم $number بانتظار الاستلام الفعلي.',
      extraData: {
        'transaction_id': transactionId,
        'transaction_number': number,
      },
    );
  }

  Future<void> notifyCollectionVoucherCollected({
    required String transactionId,
    required Map<String, dynamic> transactionData,
    required bool differencePendingReview,
  }) async {
    final branchId = _string(transactionData, 'branchId');
    final number = _referenceNumber(
      transactionData,
      keys: const ['transaction_number'],
      fallbackPrefix: 'TR',
      fallbackId: transactionId,
    );
    await _send(
      recipients: {
        ...await _branchManagers(branchId),
        ...await _usersByRole('accountant'),
      },
      module: transactionsModule,
      entityCollection: 'transactions',
      entityId: transactionId,
      branchId: branchId,
      referenceNumber: number,
      notificationType: differencePendingReview
          ? 'collection_voucher_difference_pending_review'
          : 'collection_voucher_physically_collected',
      title: differencePendingReview
          ? 'فرق تحصيل بانتظار مراجعة المحاسب'
          : 'تم التحصيل الفعلي للسند',
      message: differencePendingReview
          ? 'سجل المدير العام فرقاً في السند رقم $number ويحتاج مراجعة المحاسب.'
          : 'تم التحصيل الفعلي للسند رقم $number ودخل مساره المعتاد.',
      extraData: {
        'transaction_id': transactionId,
        'transaction_number': number,
      },
    );
  }

  Future<void> notifyForStatus({
    required String transactionId,
    required String newStatus,
    String? message,
  }) async {
    final transactionDoc = await _firestore
        .collection('transactions')
        .doc(transactionId)
        .get();
    final data = transactionDoc.data();
    if (data == null) return;

    final branchId = _string(data, 'branchId');
    final transactionNumber = _referenceNumber(
      data,
      keys: const ['transaction_number'],
      fallbackPrefix: 'TR',
      fallbackId: transactionId,
    );
    final recipients = <String>{};
    String title;
    String body;

    switch (newStatus) {
      case 'pendingApprovalOfEdit':
        recipients.addAll(await _branchManagers(branchId));
        title = 'تعديل سند بانتظار الاعتماد';
        body = 'تم إرسال تعديل السند رقم $transactionNumber لاعتمادك.';
        break;
      case 'editRequestedByCollector':
      case 'rejectedByManager':
        recipients.add(_string(data, 'collectorId'));
        title = newStatus == 'rejectedByManager'
            ? 'تم رفض السند'
            : 'السند يحتاج إلى تعديل';
        body = message ?? 'يرجى مراجعة السند رقم $transactionNumber.';
        break;
      case 'approvedByManager':
        recipients.addAll(await _usersByRole('accountant'));
        title = 'سند جاهز للمراجعة المالية';
        body =
            'اعتمد المدير السند رقم $transactionNumber وأصبح جاهزا للمراجعة.';
        break;
      case 'approvedByAccountant':
        recipients.add(_string(data, 'collectorId'));
        recipients.addAll(await _branchManagers(branchId));
        title = 'تم الاعتماد النهائي للسند';
        body = 'تم اعتماد السند رقم $transactionNumber اعتمادا نهائيا.';
        break;
      case 'pending':
        recipients.addAll(await _branchManagers(branchId));
        title = 'سند معاد بانتظار الاعتماد';
        body = 'أعيد السند رقم $transactionNumber إلى مرحلة اعتماد المدير.';
        break;
      default:
        return;
    }

    await _send(
      recipients: recipients,
      module: transactionsModule,
      entityCollection: 'transactions',
      entityId: transactionId,
      branchId: branchId,
      referenceNumber: transactionNumber,
      notificationType: 'transaction_status_$newStatus',
      title: title,
      message: body,
      extraData: {
        'transaction_id': transactionId,
        'transaction_number': transactionNumber,
      },
    );
  }

  /// Collection-voucher amendments are sent only to the users who approved
  /// this exact voucher before, rather than broadcasting to every user in a
  /// matching role.
  Future<void> notifyCollectionAmendment({
    required String transactionId,
    required List<Map<String, dynamic>> approvers,
  }) async {
    final document = await _firestore
        .collection('transactions')
        .doc(transactionId)
        .get();
    final data = document.data();
    if (data == null) return;
    final number = _referenceNumber(
      data,
      keys: const ['transaction_number'],
      fallbackPrefix: 'TR',
      fallbackId: transactionId,
    );
    await _send(
      recipients: approvers
          .map((approver) => _string(approver, 'user_id'))
          .where((uid) => uid.isNotEmpty)
          .toSet(),
      module: transactionsModule,
      entityCollection: 'transactions',
      entityId: transactionId,
      branchId: _string(data, 'branchId'),
      referenceNumber: number,
      notificationType: 'collection_amendment_requested',
      title: 'تعديل سند تحصيل بانتظار موافقتك',
      message: 'يوجد تعديل على السند رقم $number يحتاج مراجعتك وموافقتك.',
      extraData: {
        'transaction_id': transactionId,
        'transaction_number': number,
      },
    );
  }

  Future<void> notifyCollectionAmendmentProgress({
    required String transactionId,
    required List<Map<String, dynamic>> approvers,
    required bool completed,
  }) async {
    final document = await _firestore
        .collection('transactions')
        .doc(transactionId)
        .get();
    final data = document.data();
    if (data == null) return;
    final number = _referenceNumber(
      data,
      keys: const ['transaction_number'],
      fallbackPrefix: 'TR',
      fallbackId: transactionId,
    );
    await _send(
      recipients: approvers
          .map((approver) => _string(approver, 'user_id'))
          .where((uid) => uid.isNotEmpty)
          .toSet(),
      module: transactionsModule,
      entityCollection: 'transactions',
      entityId: transactionId,
      branchId: _string(data, 'branchId'),
      referenceNumber: number,
      notificationType: completed
          ? 'collection_amendment_completed'
          : 'collection_amendment_progress',
      title: completed
          ? 'تم تطبيق تعديل سند التحصيل'
          : 'تعديل سند التحصيل بانتظار موافقات أخرى',
      message: completed
          ? 'اكتملت جميع الموافقات وتم تحديث السند رقم $number.'
          : 'تم تسجيل موافقة على تعديل السند رقم $number وما زالت هناك موافقات مطلوبة.',
      extraData: {
        'transaction_id': transactionId,
        'transaction_number': number,
      },
    );
  }

  Future<void> notifyForArchive({
    required String transactionId,
    bool completed = false,
  }) async {
    final transactionDoc = await _firestore
        .collection('transactions')
        .doc(transactionId)
        .get();
    final data = transactionDoc.data();
    if (data == null) return;

    final branchId = _string(data, 'branchId');
    final transactionNumber = _referenceNumber(
      data,
      keys: const ['transaction_number'],
      fallbackPrefix: 'TR',
      fallbackId: transactionId,
    );
    final recipients = <String>{};
    if (completed) {
      for (final approval in archiveApprovalsOf(data).values) {
        if (approval is Map && approval['user_id'] is String) {
          recipients.add(approval['user_id'] as String);
        }
      }
    } else {
      if (!hasArchiveApproval(data, 'collector')) {
        recipients.add(_string(data, 'collectorId'));
      }
      if (!hasArchiveApproval(data, 'manager')) {
        recipients.addAll(await _branchManagers(branchId));
      }
      if (!hasArchiveApproval(data, 'accountant')) {
        recipients.addAll(await _usersByRole('accountant'));
      }
    }

    await _send(
      recipients: recipients,
      module: transactionsModule,
      entityCollection: 'transactions',
      entityId: transactionId,
      branchId: branchId,
      referenceNumber: transactionNumber,
      notificationType: completed
          ? 'transaction_archive_completed'
          : 'transaction_archive_requested',
      title: completed ? 'تمت أرشفة السند' : 'طلب أرشفة يحتاج اعتمادك',
      message: completed
          ? 'اكتملت الموافقات وتمت أرشفة السند رقم $transactionNumber.'
          : 'السند رقم $transactionNumber ينتظر موافقتك على الأرشفة.',
      extraData: {
        'transaction_id': transactionId,
        'transaction_number': transactionNumber,
      },
    );
  }

  Future<void> notifyConsumableRequestCreated({
    required String requestId,
    required Map<String, dynamic> requestData,
  }) async {
    final branchId = _string(requestData, 'branch_id');
    final number = _referenceNumber(
      requestData,
      keys: const ['request_number'],
      fallbackPrefix: 'CR',
      fallbackId: requestId,
    );

    await _send(
      recipients: await _usersByRole('collector'),
      module: consumableRequestsModule,
      entityCollection: consumableRequestsModule,
      entityId: requestId,
      branchId: branchId,
      referenceNumber: number,
      notificationType: 'consumable_request_created',
      title: 'طلب مستهلكات جديد',
      message: 'طلب المستهلكات رقم $number بانتظار مراجعة المدير العام.',
      extraData: {'consumable_request_id': requestId},
    );
  }

  Future<void> notifyBranchRequestCreated({
    required String requestId,
    required Map<String, dynamic> requestData,
  }) async {
    final branchId = _string(requestData, 'branch_id');
    final title = _string(requestData, 'title');
    final recipientRole = _string(requestData, 'executor_role') == 'accountant'
        ? 'accountant'
        : 'collector';
    final recipientLabel = recipientRole == 'accountant'
        ? 'المحاسب'
        : 'المدير العام';
    await _send(
      recipients: await _usersByRole(recipientRole),
      module: branchRequestsModule,
      entityCollection: branchRequestsModule,
      entityId: requestId,
      branchId: branchId,
      referenceNumber: requestId,
      notificationType: 'branch_request_created',
      title: 'طلب جديد من فرع',
      message:
          'ورد طلب جديد من الفرع للمراجعة لدى $recipientLabel: ${title.isEmpty ? 'بدون عنوان' : title}.',
      extraData: {'branch_request_id': requestId},
    );
  }

  Future<void> notifyBranchRequestCompleted({
    required String requestId,
    required Map<String, dynamic> requestData,
  }) async {
    final branchId = _string(requestData, 'branch_id');
    final title = _string(requestData, 'title');
    final isAssignedTask =
        _string(requestData, 'direction') == 'administration_to_branch';
    await _send(
      recipients: {
        _string(requestData, 'created_by'),
        ...await _branchManagers(branchId),
      },
      module: branchRequestsModule,
      entityCollection: branchRequestsModule,
      entityId: requestId,
      branchId: branchId,
      referenceNumber: requestId,
      notificationType: 'branch_request_completed',
      title: isAssignedTask ? 'تم إنجاز مهمة الفرع' : 'تم إكمال طلب الفرع',
      message: isAssignedTask
          ? 'أكمل الفرع المهمة: ${title.isEmpty ? 'بدون عنوان' : title}.'
          : 'تم إكمال طلبك: ${title.isEmpty ? 'بدون عنوان' : title}.',
      extraData: {'branch_request_id': requestId},
    );
  }

  Future<void> notifyBranchTaskAssigned({
    required String requestId,
    required Map<String, dynamic> requestData,
  }) async {
    final branchId = _string(requestData, 'branch_id');
    final title = _string(requestData, 'title');
    await _send(
      recipients: await _branchManagers(branchId),
      module: branchRequestsModule,
      entityCollection: branchRequestsModule,
      entityId: requestId,
      branchId: branchId,
      referenceNumber: requestId,
      notificationType: 'branch_task_assigned',
      title: 'مهمة جديدة للفرع',
      message: 'وردت مهمة جديدة: ${title.isEmpty ? 'بدون عنوان' : title}.',
      extraData: {'branch_request_id': requestId},
    );
  }

  Future<void> notifyAdministrativeTaskAssigned({
    required String requestId,
    required Map<String, dynamic> requestData,
  }) async {
    final title = _string(requestData, 'title');
    final recipientRole = _string(requestData, 'executor_role');
    final sourceLabel = _string(requestData, 'created_by_role') == 'accountant'
        ? 'المحاسب'
        : 'المدير العام';
    await _send(
      recipients: await _usersByRole(recipientRole),
      module: branchRequestsModule,
      entityCollection: branchRequestsModule,
      entityId: requestId,
      branchId: BranchRequestFields.administrationScopeId,
      referenceNumber: requestId,
      notificationType: 'administrative_task_assigned',
      title: 'مهمة جديدة من الإدارة',
      message:
          'وردت لك مهمة من $sourceLabel: ${title.isEmpty ? 'بدون عنوان' : title}.',
      extraData: {'branch_request_id': requestId},
    );
  }

  Future<void> notifyBranchRequestRejected({
    required String requestId,
    required Map<String, dynamic> requestData,
  }) async {
    final branchId = _string(requestData, 'branch_id');
    final title = _string(requestData, 'title');
    final creator = _string(requestData, 'created_by');
    await _send(
      recipients: {creator},
      module: branchRequestsModule,
      entityCollection: branchRequestsModule,
      entityId: requestId,
      branchId: branchId,
      referenceNumber: requestId,
      notificationType: 'branch_request_rejected',
      title: 'تم رفض الطلب',
      message: 'تم رفض الطلب: ${title.isEmpty ? 'بدون عنوان' : title}.',
      extraData: {'branch_request_id': requestId},
    );
  }

  Future<void> notifyConsumableCollectorReviewed({
    required String requestId,
    required Map<String, dynamic> requestData,
  }) async {
    final branchId = _string(requestData, 'branch_id');
    final number = _referenceNumber(
      requestData,
      keys: const ['request_number'],
      fallbackPrefix: 'CR',
      fallbackId: requestId,
    );

    await _send(
      recipients: await _usersByRole('accountant'),
      module: consumableRequestsModule,
      entityCollection: consumableRequestsModule,
      entityId: requestId,
      branchId: branchId,
      referenceNumber: number,
      notificationType: 'consumable_collector_reviewed',
      title: 'طلب مستهلكات جاهز للمحاسبة',
      message: 'تمت مراجعة طلب المستهلكات رقم $number وهو بانتظار اعتمادك.',
      extraData: {'consumable_request_id': requestId},
    );
  }

  Future<void> notifyConsumableAccountingApproved({
    required String requestId,
    required Map<String, dynamic> requestData,
  }) async {
    final branchId = _string(requestData, 'branch_id');
    final number = _referenceNumber(
      requestData,
      keys: const ['request_number'],
      fallbackPrefix: 'CR',
      fallbackId: requestId,
    );

    await _send(
      recipients: {
        _string(requestData, 'created_by'),
        _string(requestData, 'reviewed_by'),
      },
      module: consumableRequestsModule,
      entityCollection: consumableRequestsModule,
      entityId: requestId,
      branchId: branchId,
      referenceNumber: number,
      notificationType: 'consumable_accounting_approved',
      title: 'تم اعتماد طلب المستهلكات',
      message: 'اعتمد المحاسب طلب المستهلكات رقم $number نهائيا.',
      extraData: {'consumable_request_id': requestId},
    );
  }

  Future<void> notifyConsumableRequestRejected({
    required String requestId,
    required Map<String, dynamic> requestData,
  }) async {
    final branchId = _string(requestData, 'branch_id');
    final number = _referenceNumber(
      requestData,
      keys: const ['request_number'],
      fallbackPrefix: 'CR',
      fallbackId: requestId,
    );
    final rejectedByRole = _string(requestData, 'rejected_by_role');

    // The requesting manager always receives the decision. If Accounting
    // rejects after the collector review, the recorded collector is relevant
    // too. _send de-duplicates recipients and drops the rejecting actor.
    final recipients = <String>{_string(requestData, 'created_by')};
    if (rejectedByRole == 'accountant') {
      recipients.add(_string(requestData, 'reviewed_by'));
    }
    recipients.remove(_string(requestData, 'rejected_by'));

    await _send(
      recipients: recipients,
      module: consumableRequestsModule,
      entityCollection: consumableRequestsModule,
      entityId: requestId,
      branchId: branchId,
      referenceNumber: number,
      notificationType: 'consumable_request_rejected',
      title: 'تم رفض طلب المستهلكات',
      message: 'تم رفض طلب المستهلكات رقم $number مع حفظ السبب في سجل الطلب.',
      extraData: {'consumable_request_id': requestId},
    );
  }

  Future<void> notifyCashExpenseCreated({
    required String requestId,
    required Map<String, dynamic> requestData,
  }) async {
    final branchId = _string(requestData, 'branch_id');
    final number = _cashExpenseNumber(requestId, requestData);
    final administrationFunded =
        requestData['funding_source'] == 'administration';

    await _send(
      recipients: await _usersByRole(
        administrationFunded ? 'accountant' : 'collector',
      ),
      module: cashExpenseRequestsModule,
      entityCollection: cashExpenseRequestsModule,
      entityId: requestId,
      branchId: branchId,
      referenceNumber: number,
      notificationType: administrationFunded
          ? 'cash_expense_general_manager_approved'
          : 'cash_expense_created',
      title: administrationFunded
          ? 'سند صرف إدارة جاهز للمحاسبة'
          : 'سند صرف نقدي جديد',
      message: administrationFunded
          ? 'سند صرف الإدارة رقم $number بانتظار إدخاله محاسبياً للفرع.'
          : 'سند الصرف رقم $number بانتظار مراجعة المدير العام.',
      extraData: {'cash_expense_request_id': requestId},
    );
  }

  Future<void> notifyCashExpenseGeneralManagerDecision({
    required String requestId,
    required Map<String, dynamic> requestData,
    required bool approved,
  }) async {
    final branchId = _string(requestData, 'branch_id');
    final number = _cashExpenseNumber(requestId, requestData);
    final status = _string(requestData, 'status');
    final recipients = <String>{};
    late final String title;
    late final String body;
    late final String type;

    if (!approved || status == 'rejectedByGeneralManager') {
      recipients.add(_string(requestData, 'created_by'));
      title = 'تم رفض سند الصرف';
      body = 'رفض المدير العام سند الصرف رقم $number. يرجى مراجعته.';
      type = 'cash_expense_rejected_by_general_manager';
    } else if (status == 'pendingInvoiceAttachment') {
      recipients.add(_string(requestData, 'created_by'));
      title = 'سند الصرف يحتاج فاتورة';
      body =
          'اعتمد المدير العام سند الصرف رقم $number وهو بانتظار إرفاق الفاتورة.';
      type = 'cash_expense_invoice_required';
    } else {
      recipients.addAll(await _usersByRole('accountant'));
      title = 'سند صرف جاهز للمحاسبة';
      body = 'اعتمد المدير العام سند الصرف رقم $number وهو بانتظار اعتمادك.';
      type = 'cash_expense_general_manager_approved';
    }

    await _send(
      recipients: recipients,
      module: cashExpenseRequestsModule,
      entityCollection: cashExpenseRequestsModule,
      entityId: requestId,
      branchId: branchId,
      referenceNumber: number,
      notificationType: type,
      title: title,
      message: body,
      extraData: {'cash_expense_request_id': requestId},
    );
  }

  Future<void> notifyCashExpenseInvoiceReady({
    required String requestId,
    required Map<String, dynamic> requestData,
  }) async {
    final branchId = _string(requestData, 'branch_id');
    final number = _cashExpenseNumber(requestId, requestData);

    await _send(
      recipients: await _usersByRole('accountant'),
      module: cashExpenseRequestsModule,
      entityCollection: cashExpenseRequestsModule,
      entityId: requestId,
      branchId: branchId,
      referenceNumber: number,
      notificationType: 'cash_expense_invoice_ready',
      title: 'سند صرف بانتظار الاعتماد المحاسبي',
      message: 'تم تجهيز فاتورة سند الصرف رقم $number لاعتماد المحاسب.',
      extraData: {'cash_expense_request_id': requestId},
    );
  }

  Future<void> notifyCashExpenseAccountingApproved({
    required String requestId,
    required Map<String, dynamic> requestData,
  }) async {
    final branchId = _string(requestData, 'branch_id');
    final number = _cashExpenseNumber(requestId, requestData);

    await _send(
      recipients: {
        _string(requestData, 'created_by'),
        _string(requestData, 'reviewed_by'),
        _string(requestData, 'invoice_approved_by'),
      },
      module: cashExpenseRequestsModule,
      entityCollection: cashExpenseRequestsModule,
      entityId: requestId,
      branchId: branchId,
      referenceNumber: number,
      notificationType: 'cash_expense_accounting_approved',
      title: 'تم اعتماد سند الصرف',
      message: 'اعتمد المحاسب سند الصرف رقم $number نهائيا.',
      extraData: {'cash_expense_request_id': requestId},
    );
  }

  Future<void> notifyCashExpenseEditRequested({
    required String requestId,
    required Map<String, dynamic> requestData,
  }) async {
    final branchId = _string(requestData, 'branch_id');
    final number = _cashExpenseNumber(requestId, requestData);

    await _send(
      recipients: await _cashExpenseEditPendingRecipients(requestData),
      module: cashExpenseRequestsModule,
      entityCollection: cashExpenseRequestsModule,
      entityId: requestId,
      branchId: branchId,
      referenceNumber: number,
      notificationType: 'cash_expense_edit_requested',
      title: 'طلب تعديل سند صرف',
      message: 'سند الصرف رقم $number لديه طلب تعديل بانتظار موافقتك.',
      extraData: {'cash_expense_request_id': requestId},
    );
  }

  Future<void> notifyCashExpenseEditDecision({
    required String requestId,
    required Map<String, dynamic> requestData,
    required bool approved,
  }) async {
    final branchId = _string(requestData, 'branch_id');
    final number = _cashExpenseNumber(requestId, requestData);
    final editRequest = _map(requestData['edit_request']);
    final allApproved = _cashExpenseEditApprovalsComplete(requestData);
    final rejected =
        !approved || _string(requestData, 'status') != 'editPendingApprovals';
    final recipients = <String>{};
    late final String title;
    late final String body;
    late final String type;

    if (rejected && !allApproved) {
      recipients.add(_string(editRequest, 'requested_by'));
      recipients.add(_string(requestData, 'created_by'));
      title = 'تم رفض طلب تعديل سند الصرف';
      body = 'تم رفض طلب تعديل سند الصرف رقم $number.';
      type = 'cash_expense_edit_rejected';
    } else if (allApproved) {
      recipients.add(_string(requestData, 'created_by'));
      title = 'اكتملت موافقات تعديل سند الصرف';
      body = 'اكتملت موافقات تعديل سند الصرف رقم $number وتم تطبيق التعديلات.';
      type = 'cash_expense_edit_fully_approved';
    } else {
      return;
    }

    await _send(
      recipients: recipients,
      module: cashExpenseRequestsModule,
      entityCollection: cashExpenseRequestsModule,
      entityId: requestId,
      branchId: branchId,
      referenceNumber: number,
      notificationType: type,
      title: title,
      message: body,
      extraData: {'cash_expense_request_id': requestId},
    );
  }

  Future<void> notifyCashExpenseManagerUpdatedAfterEdit({
    required String requestId,
    required Map<String, dynamic> requestData,
  }) async {
    final branchId = _string(requestData, 'branch_id');
    final number = _cashExpenseNumber(requestId, requestData);

    await _send(
      recipients: await _usersByRole('collector'),
      module: cashExpenseRequestsModule,
      entityCollection: cashExpenseRequestsModule,
      entityId: requestId,
      branchId: branchId,
      referenceNumber: number,
      notificationType: 'cash_expense_manager_updated_after_edit',
      title: 'سند صرف معدل بانتظار المراجعة',
      message: 'عدّل مدير الفرع سند الصرف رقم $number قبل مراجعة المدير العام.',
      extraData: {'cash_expense_request_id': requestId},
    );
  }

  Future<void> notifyInterBranchRequestCreated({
    required String invoiceId,
    required Map<String, dynamic> invoiceData,
  }) async {
    final sendingBranchId = _string(invoiceData, 'sending_branch_id');
    final number = _interBranchReference(invoiceId, invoiceData);

    await _send(
      recipients: await _branchManagers(sendingBranchId),
      module: interBranchInvoicesModule,
      entityCollection: interBranchInvoicesModule,
      entityId: invoiceId,
      branchId: sendingBranchId,
      branchIds: _interBranchIds(invoiceData),
      referenceNumber: number,
      notificationType: 'inter_branch_request_created',
      title: 'طلب بين الفروع بانتظارك',
      message:
          'يوجد طلب منتجات بين الفروع رقم $number بانتظار موافقة الفرع المورد.',
      extraData: {'inter_branch_invoice_id': invoiceId},
    );
  }

  Future<void> notifyInterBranchSupplierDecision({
    required String invoiceId,
    required Map<String, dynamic> invoiceData,
    required bool approved,
  }) async {
    final receivingBranchId = _string(invoiceData, 'receiving_branch_id');
    final sendingBranchId = _string(invoiceData, 'sending_branch_id');
    final number = _interBranchReference(invoiceId, invoiceData);

    await _send(
      recipients: await _branchManagers(receivingBranchId),
      module: interBranchInvoicesModule,
      entityCollection: interBranchInvoicesModule,
      entityId: invoiceId,
      branchId: receivingBranchId,
      branchIds: _interBranchIds(invoiceData),
      referenceNumber: number,
      notificationType: approved
          ? 'inter_branch_supplier_approved'
          : 'inter_branch_supplier_rejected',
      title: approved ? 'تم إنشاء فاتورة بين الفروع' : 'تم رفض طلب بين الفروع',
      message: approved
          ? 'وافق الفرع المورد على الطلب رقم $number وهو بانتظار استلامك.'
          : 'رفض الفرع المورد الطلب رقم $number.',
      extraData: {
        'inter_branch_invoice_id': invoiceId,
        'sending_branch_id': sendingBranchId,
        'receiving_branch_id': receivingBranchId,
      },
    );
  }

  Future<void> notifyInterBranchReceiptConfirmed({
    required String invoiceId,
    required Map<String, dynamic> invoiceData,
  }) async {
    final sendingBranchId = _string(invoiceData, 'sending_branch_id');
    final number = _interBranchReference(invoiceId, invoiceData);

    await _send(
      recipients: await _usersByRole('collector'),
      module: interBranchInvoicesModule,
      entityCollection: interBranchInvoicesModule,
      entityId: invoiceId,
      branchId: sendingBranchId,
      branchIds: _interBranchIds(invoiceData),
      referenceNumber: number,
      notificationType: 'inter_branch_receipt_confirmed',
      title: 'فاتورة بين الفروع بانتظار التسعير',
      message:
          'تم تأكيد استلام الفاتورة رقم $number وهي بانتظار إدخال الأسعار.',
      extraData: {'inter_branch_invoice_id': invoiceId},
    );
  }

  Future<void> notifyInterBranchPricesEntered({
    required String invoiceId,
    required Map<String, dynamic> invoiceData,
  }) async {
    final sendingBranchId = _string(invoiceData, 'sending_branch_id');
    final number = _interBranchReference(invoiceId, invoiceData);

    await _send(
      recipients: await _usersByRole('accountant'),
      module: interBranchInvoicesModule,
      entityCollection: interBranchInvoicesModule,
      entityId: invoiceId,
      branchId: sendingBranchId,
      branchIds: _interBranchIds(invoiceData),
      referenceNumber: number,
      notificationType: 'inter_branch_prices_entered',
      title: 'فاتورة بين الفروع جاهزة للمحاسبة',
      message:
          'تم إدخال أسعار الفاتورة رقم $number وهي بانتظار الترحيل المحاسبي.',
      extraData: {'inter_branch_invoice_id': invoiceId},
    );
  }

  Future<void> notifyInterBranchAccountingPosted({
    required String invoiceId,
    required Map<String, dynamic> invoiceData,
  }) async {
    final sendingBranchId = _string(invoiceData, 'sending_branch_id');
    final receivingBranchId = _string(invoiceData, 'receiving_branch_id');
    final number = _interBranchReference(invoiceId, invoiceData);

    await _send(
      recipients: {
        ...await _branchManagers(sendingBranchId),
        ...await _branchManagers(receivingBranchId),
        ...await _usersByRole('collector'),
      },
      module: interBranchInvoicesModule,
      entityCollection: interBranchInvoicesModule,
      entityId: invoiceId,
      branchId: sendingBranchId,
      branchIds: _interBranchIds(invoiceData),
      referenceNumber: number,
      notificationType: 'inter_branch_accounting_posted',
      title: 'تم ترحيل فاتورة بين الفروع',
      message: 'تم ترحيل الفاتورة رقم $number محاسبيا.',
      extraData: {'inter_branch_invoice_id': invoiceId},
    );
  }

  Future<void> notifyInterBranchSharedRequest({
    required String invoiceId,
    required Map<String, dynamic> invoiceData,
    required bool isCancellation,
  }) async {
    final sendingBranchId = _string(invoiceData, 'sending_branch_id');
    final number = _interBranchReference(invoiceId, invoiceData);
    final approvals = _map(
      invoiceData[isCancellation ? 'cancellation_approvals' : 'edit_approvals'],
    );

    await _send(
      recipients: await _interBranchApprovalRecipients(invoiceData, approvals),
      module: interBranchInvoicesModule,
      entityCollection: interBranchInvoicesModule,
      entityId: invoiceId,
      branchId: sendingBranchId,
      branchIds: _interBranchIds(invoiceData),
      referenceNumber: number,
      notificationType: isCancellation
          ? 'inter_branch_cancellation_requested'
          : 'inter_branch_edit_requested',
      title: isCancellation ? 'طلب إلغاء فاتورة' : 'طلب تعديل فاتورة',
      message: isCancellation
          ? 'الفاتورة رقم $number لديها طلب إلغاء بانتظار موافقتك.'
          : 'الفاتورة رقم $number لديها طلب تعديل بانتظار موافقتك.',
      extraData: {'inter_branch_invoice_id': invoiceId},
    );
  }

  Future<void> notifyInterBranchSharedDecision({
    required String invoiceId,
    required Map<String, dynamic> invoiceData,
    required bool isCancellation,
    required bool approved,
  }) async {
    final sendingBranchId = _string(invoiceData, 'sending_branch_id');
    final receivingBranchId = _string(invoiceData, 'receiving_branch_id');
    final number = _interBranchReference(invoiceId, invoiceData);
    final status = _string(invoiceData, 'status');
    final request = _map(
      invoiceData[isCancellation ? 'cancellation_request' : 'edit_request'],
    );
    final requestStatus = isCancellation
        ? 'cancellationPendingApprovals'
        : 'editPendingApprovals';
    final complete = status != requestStatus;

    if (!complete) return;

    final recipients = <String>{
      _string(request, 'requested_by'),
      ...await _branchManagers(sendingBranchId),
      ...await _branchManagers(receivingBranchId),
    };
    late final String title;
    late final String body;
    late final String type;

    if (!approved) {
      title = isCancellation
          ? 'تم رفض طلب إلغاء الفاتورة'
          : 'تم رفض طلب تعديل الفاتورة';
      body = isCancellation
          ? 'تم رفض طلب إلغاء الفاتورة رقم $number.'
          : 'تم رفض طلب تعديل الفاتورة رقم $number.';
      type = isCancellation
          ? 'inter_branch_cancellation_rejected'
          : 'inter_branch_edit_rejected';
    } else {
      title = isCancellation ? 'تم إلغاء الفاتورة' : 'تم اعتماد تعديل الفاتورة';
      body = isCancellation
          ? 'اكتملت موافقات إلغاء الفاتورة رقم $number.'
          : 'اكتملت موافقات تعديل الفاتورة رقم $number.';
      type = isCancellation
          ? 'inter_branch_cancellation_approved'
          : 'inter_branch_edit_approved';
    }

    await _send(
      recipients: recipients,
      module: interBranchInvoicesModule,
      entityCollection: interBranchInvoicesModule,
      entityId: invoiceId,
      branchId: sendingBranchId,
      branchIds: _interBranchIds(invoiceData),
      referenceNumber: number,
      notificationType: type,
      title: title,
      message: body,
      extraData: {'inter_branch_invoice_id': invoiceId},
    );
  }

  Future<Set<String>> _branchManagers(String branchId) async {
    final recipients = <String>{};
    if (branchId.isEmpty) return recipients;

    final branchDoc = await _firestore
        .collection('branches')
        .doc(branchId)
        .get();
    final assignedManager =
        branchDoc.data()?['branch_manager_id'] as String? ?? '';
    if (assignedManager.isNotEmpty) {
      final manager = await _firestore
          .collection('users')
          .doc(assignedManager)
          .get();
      if (_isActiveNotificationRecipient(manager.data(), role: 'manager')) {
        recipients.add(assignedManager);
      }
    }

    final branchUsers = await _firestore
        .collection('users')
        .where('branchId', isEqualTo: branchId)
        .get();
    recipients.addAll(
      branchUsers.docs
          .where(
            (doc) =>
                _isActiveNotificationRecipient(doc.data(), role: 'manager'),
          )
          .map((doc) => doc.id),
    );
    return recipients;
  }

  Future<Set<String>> _usersByRole(String role) async {
    final snapshot = await _firestore
        .collection('users')
        .where('role', isEqualTo: role)
        .get();
    return snapshot.docs
        .where((doc) => _isActiveNotificationRecipient(doc.data(), role: role))
        .map((doc) => doc.id)
        .toSet();
  }

  Future<Set<String>> _cashExpenseEditPendingRecipients(
    Map<String, dynamic> data,
  ) async {
    final approvals = _map(data['edit_approvals']);
    final requiredParties = _cashExpenseEditRequiredParties(data);
    final branchId = _string(data, 'branch_id');
    final recipients = <String>{};
    if (requiredParties.contains('manager') && approvals['manager'] is! Map) {
      recipients.addAll(await _branchManagers(branchId));
    }
    if (requiredParties.contains('general_manager') &&
        approvals['general_manager'] is! Map) {
      recipients.addAll(await _usersByRole('collector'));
    }
    if (requiredParties.contains('accountant') &&
        approvals['accountant'] is! Map) {
      recipients.addAll(await _usersByRole('accountant'));
    }
    return recipients;
  }

  bool _cashExpenseEditApprovalsComplete(Map<String, dynamic> data) {
    final approvals = _map(data['edit_approvals']);
    return _cashExpenseEditRequiredParties(data).every(
      (party) =>
          approvals[party] is Map && approvals[party]['approved'] == true,
    );
  }

  List<String> _cashExpenseEditRequiredParties(Map<String, dynamic> data) {
    final editRequest = _map(data['edit_request']);
    final value = editRequest['required_parties'];
    if (value is List) {
      final parties = value.map((item) => item.toString()).toSet().toList();
      if (parties.isNotEmpty &&
          parties.every(
            (party) =>
                party == 'manager' ||
                party == 'general_manager' ||
                party == 'accountant',
          )) {
        return parties;
      }
    }
    return const ['manager', 'general_manager', 'accountant'];
  }

  Future<Set<String>> _interBranchApprovalRecipients(
    Map<String, dynamic> data,
    Map<String, dynamic> approvals,
  ) async {
    final recipients = <String>{};
    final sendingBranchId = _string(data, 'sending_branch_id');
    final receivingBranchId = _string(data, 'receiving_branch_id');
    if (approvals['supplyingManager'] is! Map) {
      recipients.addAll(await _branchManagers(sendingBranchId));
    }
    if (approvals['receivingManager'] is! Map) {
      recipients.addAll(await _branchManagers(receivingBranchId));
    }
    if (approvals['accountant'] is! Map) {
      recipients.addAll(await _usersByRole('accountant'));
    }
    return recipients;
  }

  Future<void> _send({
    required Set<String> recipients,
    required String module,
    required String entityCollection,
    required String entityId,
    required String title,
    required String message,
    String? branchId,
    Iterable<String>? branchIds,
    String? referenceNumber,
    String? notificationType,
    Map<String, dynamic> extraData = const {},
  }) async {
    final senderId = FirebaseAuth.instance.currentUser?.uid;
    recipients.removeWhere((uid) => uid.isEmpty || uid == senderId);
    if (recipients.isEmpty) return;

    final activeRecipients = <String>{};
    await Future.wait(
      recipients.map((recipientId) async {
        try {
          final user = await _firestore
              .collection('users')
              .doc(recipientId)
              .get();
          if (_isActiveNotificationRecipient(user.data())) {
            activeRecipients.add(recipientId);
          }
        } catch (_) {
          // A notification must never be redirected merely because a profile
          // lookup failed. The business transition remains authoritative.
        }
      }),
    );
    if (activeRecipients.isEmpty) return;

    final cleanBranchIds = branchIds
        ?.where((id) => id.trim().isNotEmpty)
        .map((id) => id.trim())
        .toSet()
        .toList();
    final batch = _firestore.batch();
    for (final recipientId in activeRecipients) {
      final ref = _firestore.collection('notifications').doc();
      batch.set(ref, {
        'id': ref.id,
        'recipient_id': recipientId,
        'title': title,
        'message': message,
        'is_read': false,
        'push_status': 'pending',
        'module': module,
        'entity_collection': entityCollection,
        'entity_id': entityId,
        if ((branchId ?? '').trim().isNotEmpty) 'branch_id': branchId!.trim(),
        if (cleanBranchIds != null && cleanBranchIds.isNotEmpty)
          'branch_ids': cleanBranchIds,
        if ((referenceNumber ?? '').trim().isNotEmpty)
          'reference_number': referenceNumber!.trim(),
        if ((notificationType ?? '').trim().isNotEmpty)
          'notification_type': notificationType!.trim(),
        ...extraData,
        'created_at': FieldValue.serverTimestamp(),
      });
    }
    await batch.commit();
  }

  String _cashExpenseNumber(String requestId, Map<String, dynamic> data) {
    return _referenceNumber(
      data,
      keys: const ['request_number'],
      fallbackPrefix: 'CE',
      fallbackId: requestId,
    );
  }

  String _interBranchReference(String invoiceId, Map<String, dynamic> data) {
    return _referenceNumber(
      data,
      keys: const ['invoice_number'],
      fallbackPrefix: 'IB',
      fallbackId: invoiceId,
    );
  }

  List<String> _interBranchIds(Map<String, dynamic> data) {
    return [
      _string(data, 'sending_branch_id'),
      _string(data, 'receiving_branch_id'),
    ].where((id) => id.isNotEmpty).toSet().toList();
  }

  String _referenceNumber(
    Map<String, dynamic> data, {
    required List<String> keys,
    required String fallbackPrefix,
    required String fallbackId,
  }) {
    for (final key in keys) {
      final value = _string(data, key);
      if (value.isNotEmpty && value != '-') return value;
    }
    return '$fallbackPrefix-${_shortId(fallbackId)}';
  }

  String _shortId(String id) => id.length > 6 ? id.substring(0, 6) : id;

  String _string(Map<String, dynamic> data, String key) {
    return data[key]?.toString().trim() ?? '';
  }

  bool _isActiveNotificationRecipient(
    Map<String, dynamic>? profile, {
    String? role,
  }) {
    if (profile == null || profile['isActive'] == false) return false;
    if (profile['mustChangePassword'] == true) return false;
    return role == null || profile['role'] == role;
  }

  Map<String, dynamic> _map(dynamic value) {
    if (value is! Map) return <String, dynamic>{};
    return Map<String, dynamic>.from(value);
  }
}
