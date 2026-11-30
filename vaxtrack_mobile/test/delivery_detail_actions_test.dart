import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:vaxtrack_mobile/models/delivery.dart';

/// The delivery detail screen must offer a Delayed delivery its actions.
///
/// The model has always said a Delayed delivery can be resumed
/// (`canResumeTransit`, see order_workflow_test.dart), but build() skipped the
/// whole action area for `delayed`, so Resume Transit never appeared and the
/// rider was stuck: a Delayed delivery cannot be completed until it is resumed
/// (2026-11-29, seen on a phone).
///
/// DeliveryDetailScreen creates its Firebase services on construction, so it
/// cannot be pumped without Firebase; like auth_gate_rebuild_test.dart this
/// checks the source facts the behaviour rests on.
void main() {
  final source =
      File('lib/screens/delivery_detail_screen.dart').readAsStringSync();

  // The condition that decides whether _actionButtons() is rendered at all.
  final guard = RegExp(r'if \(([^)]*?)\)\s*\.\.\.\[\s*const SizedBox\(height: 16\),\s*_actionButtons\(\)')
      .firstMatch(source);

  test('the action area is rendered for a Delayed delivery', () {
    expect(guard, isNotNull, reason: 'the _actionButtons() guard moved; update this test');
    final condition = guard!.group(1)!;
    expect(condition, isNot(contains("'delayed'")),
        reason: 'excluding delayed hides Resume Transit');
    // Still hidden for finished deliveries.
    expect(condition, contains('isDelivered'));
    expect(condition, contains("'cancelled'"));
  });

  test('Resume Transit is offered from canResumeTransit and writes in_transit', () {
    expect(
      source,
      matches(RegExp(
          r"if \(d\.canResumeTransit\)\s*_actionButton\(\s*'Resume Transit',[\s\S]*?_updateStatus\('in_transit'\)")),
    );
  });

  test('the status timeline counts Delayed and failed deliveries as having left the hub', () {
    Delivery withStatus(String status) => Delivery(
          id: 'o1',
          orderNumber: 'VT-1',
          clinicName: 'C',
          clinicAddress: 'A',
          vaccineName: 'V',
          quantity: 1,
          unit: 'vials',
          priority: 'Standard',
          status: status,
          statusLabel: status,
          assignedRiderId: 'r1',
        );
    for (final s in ['in_transit', 'delayed', 'delivery_failed', 'delivered']) {
      expect(withStatus(s).hasLeftHub, isTrue, reason: s);
    }
    for (final s in ['pending_dispatch', 'assigned', 'loading', 'cancelled']) {
      expect(withStatus(s).hasLeftHub, isFalse, reason: s);
    }
    // The timeline ticks Loading and In Transit from that flag
    // (a Delayed delivery showed both unticked, 2026-11-30).
    expect(source, contains('d.isLoading || d.hasLeftHub'));
    expect(
      RegExp(r"'In Transit',\s*d\.startedAt,\s*d\.hasLeftHub").hasMatch(source),
      isTrue,
    );
  });
}
