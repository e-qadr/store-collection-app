import 'dart:convert';

import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:store_collection_app/services/purchase_invoice_api_service.dart';

void main() {
  test(
    'invoice view parses sale prices without receiving protected purchase prices',
    () async {
      final service = PurchaseInvoiceApiService(
        baseUrl: 'https://api.example.test',
        tokenProvider: () async => 'id-token',
        client: MockClient(
          (_) async => http.Response(
            jsonEncode({
              'invoice': {'id': 'purchase-1', 'revision': 1},
              'items': [],
              'sale_prices': [
                {'item_id': 'line-1', 'unit_price': 18},
              ],
            }),
            200,
          ),
        ),
      );
      final invoice = await service.fetchInvoiceDetail('purchase-1');
      expect(invoice.salePricesAvailable, isTrue);
      expect(invoice.salePrices['line-1'], 18);
      expect(invoice.withItems([]).salePrices['line-1'], 18);
      expect(invoice.data.containsKey('sale_prices'), isFalse);
    },
  );

  test(
    'creation uses the separate purchase command and keeps provisional price protected in transit',
    () async {
      late http.Request captured;
      final service = PurchaseInvoiceApiService(
        baseUrl: 'https://api.example.test',
        tokenProvider: () async => 'id-token',
        client: MockClient((request) async {
          captured = request;
          return http.Response(
            jsonEncode({
              'invoice_id': 'purchase-1',
              'purchase_number': 'PUR-1',
              'status': 'pendingReceiverReview',
              'revision': 1,
            }),
            201,
          );
        }),
      );
      final result = await service.createInvoice(
        receivingBranchId: 'branch-r',
        currency: 'YER',
        idempotencyKey: 'purchase-request-1',
        items: const [
          PurchaseInvoiceCreateItem.unmatched(
            materialName: 'مادة',
            groupText: '',
            unitText: 'حبة',
            orderedQuantity: 2,
            provisionalUnitPrice: 7,
            saleUnitPrice: 12,
            lineNotes: 'line note',
          ),
        ],
      );
      final body = jsonDecode(captured.body) as Map<String, dynamic>;
      expect(captured.url.path, '/v1/purchase-invoices');
      expect(captured.headers['authorization'], 'Bearer id-token');
      expect(body['items'][0]['provisional_unit_price'], 7);
      expect(body['items'][0]['sale_unit_price'], 12);
      expect(body['items'][0]['line_notes'], 'line note');
      expect(result.invoiceId, 'purchase-1');
    },
  );

  test(
    'backend messages are never surfaced and unresolved posting gets localized text',
    () async {
      final service = PurchaseInvoiceApiService(
        baseUrl: 'https://api.example.test',
        tokenProvider: () async => 'id-token',
        client: MockClient(
          (_) async => http.Response(
            jsonEncode({
              'error': {
                'code': 'unresolved-materials',
                'message': 'SECRET INTERNAL PRICE 12345',
              },
            }),
            409,
          ),
        ),
      );
      await expectLater(
        service.postAccounting(
          invoiceId: 'purchase-1',
          expectedRevision: 3,
          accountingReference: 'ACC-1',
          idempotencyKey: 'purchase-post-1',
        ),
        throwsA(
          isA<PurchaseInvoiceApiException>()
              .having((error) => error.code, 'code', 'unresolved-materials')
              .having(
                (error) => error.message,
                'message',
                isNot(contains('12345')),
              )
              .having((error) => error.httpStatus, 'HTTP status', 409)
              .having(
                (error) => error.sanitizedBackendMessage,
                'sanitized backend message',
                isNot(contains('SECRET INTERNAL PRICE 12345')),
              ),
        ),
      );
    },
  );

  test(
    'creation rejection exposes its safe backend code and status for diagnosis',
    () async {
      final service = PurchaseInvoiceApiService(
        baseUrl: 'https://api.example.test',
        tokenProvider: () async => 'id-token',
        client: MockClient(
          (_) async => http.Response(
            jsonEncode({
              'error': {
                'code': 'receiving-manager-not-configured',
                'message': 'The receiving branch has no active manager.',
              },
            }),
            409,
          ),
        ),
      );

      await expectLater(
        service.createInvoice(
          receivingBranchId: 'branch-r',
          currency: 'YER',
          idempotencyKey: 'purchase-request-2',
          items: const [
            PurchaseInvoiceCreateItem.catalog(
              productId: 'product-1',
              unitId: 'unit-1',
              orderedQuantity: 1,
              provisionalUnitPrice: 3,
            ),
          ],
        ),
        throwsA(
          isA<PurchaseInvoiceApiException>()
              .having(
                (error) => error.code,
                'backend code',
                'receiving-manager-not-configured',
              )
              .having((error) => error.httpStatus, 'HTTP status', 409)
              .having(
                (error) => error.message,
                'safe localized message',
                contains('مدير نشط'),
              )
              .having(
                (error) => error.sanitizedBackendMessage,
                'sanitized backend message',
                'The receiving branch has no active manager.',
              ),
        ),
      );
    },
  );

  test(
    'token acquisition failure is localized and does not send a command',
    () async {
      var requests = 0;
      final service = PurchaseInvoiceApiService(
        baseUrl: 'https://api.example.test',
        tokenProvider: () async => throw FirebaseAuthException(
          code: 'unknown',
          message: 'connection reset by peer',
        ),
        client: MockClient((_) async {
          requests++;
          return http.Response('{}', 500);
        }),
      );

      await expectLater(
        service.createInvoice(
          receivingBranchId: 'branch-r',
          currency: 'SAR',
          idempotencyKey: 'purchase-request-token-failure',
          items: const [
            PurchaseInvoiceCreateItem.catalog(
              productId: 'product-1',
              unitId: 'unit-1',
              orderedQuantity: 1,
            ),
          ],
        ),
        throwsA(
          isA<PurchaseInvoiceApiException>()
              .having((error) => error.code, 'code', 'session-refresh-failed')
              .having(
                (error) => error.message,
                'localized message',
                contains('جلسة المستخدم'),
              ),
        ),
      );
      expect(requests, 0);
    },
  );
}
