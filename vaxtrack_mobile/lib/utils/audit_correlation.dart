import 'dart:convert';
import 'dart:math';

/// Correlation ids for the server audit log (vaxtrack-web/functions/src/auditLog.js),
/// the rider-app twin of vaxtrack-web/src/services/auditCorrelation.js.
///
/// Every state-changing callable writes one `auditLog` entry per outcome, keyed
/// `{correlationId}__{action}__{outcome}`. A payload may carry the reserved
/// `_correlationId` key (8–80 of A-Z a-z 0-9 _ -); the server strips it before
/// the operation runs, so it never changes authorization or what the operation
/// does. A build that omits it gets a fresh server-made id.
///
/// One id per intentional submission:
/// - the first send gets a new opaque id;
/// - sending the SAME submission again (same callable, same payload) before it
///   has succeeded, within [kCorrelationReuseWindow], is a retry and reuses it;
/// - a success ends the submission: the next action gets a new id;
/// - an offline record carries its own id ([offlineCorrelationId]) so its
///   retries reuse it across restarts and hours without signal.
const String kCorrelationKey = '_correlationId';
const Duration kCorrelationReuseWindow = Duration(minutes: 10);
final RegExp _correlationRe = RegExp(r'^[A-Za-z0-9_-]{8,80}$');

bool isCorrelationId(Object? value) => value is String && _correlationRe.hasMatch(value);

final Random _random = Random.secure();

/// A new opaque id: 24 random bytes, base64url (32 characters).
String newCorrelationId([Random? random]) {
  final r = random ?? _random;
  final bytes = List<int>.generate(24, (_) => r.nextInt(256));
  return base64Url.encode(bytes).replaceAll('=', '');
}

/// Key order never makes two identical submissions look different.
String _stableJson(Object? value) {
  if (value is Map) {
    final keys = value.keys.map((k) => k.toString()).where((k) => k != kCorrelationKey && value[k] != null).toList()..sort();
    return '{${keys.map((k) => '${jsonEncode(k)}:${_stableJson(value[k])}').join(',')}}';
  }
  if (value is List) return '[${value.map(_stableJson).join(',')}]';
  return jsonEncode(value);
}

class _Open {
  final String key;
  final String id;
  final DateTime at;
  const _Open(this.key, this.id, this.at);
}

/// Tracks the open (not yet succeeded) submission per callable.
class CorrelationTracker {
  CorrelationTracker({String Function()? newId, DateTime Function()? now, this.window = kCorrelationReuseWindow})
      : _newId = newId ?? newCorrelationId,
        _now = now ?? DateTime.now;

  final String Function() _newId;
  final DateTime Function() _now;
  final Duration window;
  final Map<String, _Open> _open = {};

  /// The id for this submission: reused for a retry, new otherwise.
  String idFor(String name, Map<String, dynamic> payload) {
    final key = _stableJson(payload);
    final t = _now();
    final current = _open[name];
    if (current != null && current.key == key && !t.difference(current.at).isNegative && t.difference(current.at) <= window) {
      return current.id;
    }
    final id = _newId();
    _open[name] = _Open(key, id, t);
    return id;
  }

  /// The submission went through: the next action gets a new id.
  void succeeded(String name, String id) {
    if (_open[name]?.id == id) _open.remove(name);
  }
}

/// The tracker shared by the app's callable calls.
final CorrelationTracker auditCorrelation = CorrelationTracker();

/// Send [payload] with its correlation id through [send]. On failure the
/// submission stays open, so the rider's retry reuses the id. A [correlationId]
/// given by the caller (an offline record's own) is used as is.
Future<T> sendCorrelated<T>(
  String name,
  Map<String, dynamic> payload,
  Future<T> Function(Map<String, dynamic> tagged) send, {
  CorrelationTracker? tracker,
  String? correlationId,
}) async {
  final t = tracker ?? auditCorrelation;
  final fixed = isCorrelationId(correlationId);
  final id = fixed ? correlationId! : t.idFor(name, payload);
  final result = await send({...payload, kCorrelationKey: id});
  if (!fixed) t.succeeded(name, id);
  return result;
}

/// 64-bit FNV-1a over [text] from [seed]; Dart VM ints wrap like the algorithm expects.
int _fnv1a64(String text, int seed) {
  var h = seed;
  for (final unit in utf8.encode(text)) {
    h ^= unit;
    h *= 0x100000001b3;
  }
  return h;
}

String _hex64(int v) => v.toUnsigned(64).toRadixString(16).padLeft(16, '0');

/// The id of one offline record: derived from what identifies it (kind, order,
/// the moment it was recorded), so every retry of that record, after restarts
/// or days offline, sends the same id, and older saved records need no new
/// field. Opaque: nothing of the inputs is readable from it.
String offlineCorrelationId({required String kind, required String orderId, required int recordedAtMs}) {
  final source = 'offline|$kind|$orderId|$recordedAtMs';
  return 'off_${_hex64(_fnv1a64(source, 0xcbf29ce484222325))}${_hex64(_fnv1a64(source, 0x84222325cbf29ce4))}';
}
