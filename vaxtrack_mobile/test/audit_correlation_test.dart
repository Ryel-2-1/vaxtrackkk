import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:vaxtrack_mobile/utils/audit_correlation.dart';

/// The rider-app side of the audit correlation id (lib/utils/audit_correlation.dart),
/// same rules as vaxtrack-web/src/services/auditCorrelation.js.
void main() {
  late CorrelationTracker tracker;
  late DateTime clock;
  var n = 0;

  setUp(() {
    n = 0;
    clock = DateTime.utc(2026, 12, 7, 3);
    tracker = CorrelationTracker(newId: () => 'corr-${(++n).toString().padLeft(4, '0')}', now: () => clock);
  });

  Future<String?> sendOnce(String name, Map<String, dynamic> payload, {bool fail = false, String? fixed}) async {
    String? sent;
    try {
      await sendCorrelated<void>(name, payload, (tagged) async {
        sent = tagged[kCorrelationKey] as String;
        if (fail) throw const SocketException('dropped');
      }, tracker: tracker, correlationId: fixed);
    } on SocketException {
      // the caller's retry comes next
    }
    return sent;
  }

  test('ids match the server format, are 32 characters and fresh', () {
    final a = newCorrelationId();
    final b = newCorrelationId();
    expect(isCorrelationId(a), isTrue);
    expect(a.length, 32);
    expect(a, isNot(b));
    expect(isCorrelationId('bad id!'), isFalse);
  });

  test('a retry of the same submission reuses its id; key order does not matter', () async {
    final a = await sendOnce('reportDeliveryFailure', {'orderId': 'o1', 'reason': 'Clinic closed'}, fail: true);
    final b = await sendOnce('reportDeliveryFailure', {'reason': 'Clinic closed', 'orderId': 'o1'});
    expect([a, b], ['corr-0001', 'corr-0001']);
  });

  test('a success ends the submission: the next identical action gets a new id', () async {
    final a = await sendOnce('validateDeliveryCompletionGeofence', {'orderId': 'o1'});
    final b = await sendOnce('validateDeliveryCompletionGeofence', {'orderId': 'o1'});
    expect(a, isNot(b));
  });

  test('a changed payload, another callable, or an old failure starts a new submission', () async {
    final ids = <String?>[
      await sendOnce('markOrderDeliveredWithInventoryConsumption', {'orderId': 'o1'}, fail: true),
      await sendOnce('markOrderDeliveredWithInventoryConsumption', {'orderId': 'o2'}, fail: true), // changed: new
      await sendOnce('validateDeliveryCompletionGeofence', {'orderId': 'o2'}, fail: true), // other callable: new
      await sendOnce('markOrderDeliveredWithInventoryConsumption', {'orderId': 'o2'}, fail: true), // retry: reused
    ];
    clock = clock.add(kCorrelationReuseWindow + const Duration(seconds: 1));
    ids.add(await sendOnce('markOrderDeliveredWithInventoryConsumption', {'orderId': 'o2'})); // too late: new
    expect(ids, ['corr-0001', 'corr-0002', 'corr-0003', 'corr-0002', 'corr-0004']);
  });

  test('the payload reaches the server unchanged apart from the reserved key', () async {
    Map<String, dynamic>? got;
    final payload = {'orderId': 'o1', 'capture': {'latitude': 14.6, 'longitude': 121.0}};
    await sendCorrelated<void>('submitOfflineDeliveryCompletion', payload, (tagged) async => got = tagged, tracker: tracker);
    expect(Map.of(got!)..remove(kCorrelationKey), payload);
    expect(payload.containsKey(kCorrelationKey), isFalse, reason: 'the caller\'s map is not changed');
  });

  test('a caller-given id (an offline record\'s own) is sent as is and never tracked', () async {
    final id = offlineCorrelationId(kind: 'completion', orderId: 'o1', recordedAtMs: 5);
    expect(await sendOnce('submitOfflineDeliveryCompletion', {'orderId': 'o1'}, fixed: id), id);
    expect(await sendOnce('submitOfflineDeliveryCompletion', {'orderId': 'o1'}, fixed: id), id);
    expect(await sendOnce('submitOfflineDeliveryCompletion', {'orderId': 'o1'}), 'corr-0001', reason: 'a tracked send is unaffected');
  });

  test('offline ids are valid, stable, opaque and distinct per record', () {
    final a = offlineCorrelationId(kind: 'completion', orderId: 'orderAbc123', recordedAtMs: 1793606400000);
    expect(isCorrelationId(a), isTrue);
    expect(a, offlineCorrelationId(kind: 'completion', orderId: 'orderAbc123', recordedAtMs: 1793606400000));
    expect(a.contains('orderAbc123'), isFalse);
    expect(a, isNot(offlineCorrelationId(kind: 'failure', orderId: 'orderAbc123', recordedAtMs: 1793606400000)));
    expect(a, isNot(offlineCorrelationId(kind: 'completion', orderId: 'orderAbc124', recordedAtMs: 1793606400000)));
    expect(a, isNot(offlineCorrelationId(kind: 'completion', orderId: 'orderAbc123', recordedAtMs: 1793606400001)));
  });

  test('every rider callable sends through the correlation helper', () {
    final delivery = File('lib/services/delivery_service.dart').readAsStringSync();
    for (final name in ['reportDeliveryFailure', 'markOrderDeliveredWithInventoryConsumption', 'validateDeliveryCompletionGeofence']) {
      expect(delivery, matches(RegExp("sendCorrelated\\(\\s*'$name',")), reason: name);
    }
    final offline = File('lib/offline/offline_delivery_service.dart').readAsStringSync();
    expect(offline, matches(RegExp(r"sendCorrelated\(\s*'submitOfflineDeliveryCompletion',")));
    expect(offline, contains('correlationId: correlationId'));
    // No plain .httpsCallable(...).call( left anywhere in lib/.
    final plain = Directory('lib').listSync(recursive: true).whereType<File>().where((f) => f.path.endsWith('.dart')).where(
        (f) => RegExp(r"httpsCallable\('[A-Za-z]+'\)\s*\.call").hasMatch(f.readAsStringSync()));
    expect(plain.map((f) => f.path), isEmpty);
  });
}
