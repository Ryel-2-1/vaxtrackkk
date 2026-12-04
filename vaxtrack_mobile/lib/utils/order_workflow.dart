/// The order delivery lifecycle, as the Rider app sees it.
///
/// This is a deliberate duplicate of vaxtrack-web/src/services/orderWorkflow.js
/// — Dart cannot import that module, and the alternative (letting the app send
/// whatever status a screen felt like) is what this checkpoint exists to stop.
///
/// The two copies are held together by a cross-contract test: the web suite
/// parses the tables below and asserts they match the JavaScript matrices
/// exactly, so a change on one side that is not mirrored fails the build.
///
/// Firestore rules remain the independent authority. This is the client-side
/// guard that stops an illegal write leaving the device in the first place.
library;

/// Every status the system may store.
const List<String> kOrderStatuses = [
  'pending_dispatch',
  'assigned',
  'loading',
  'in_transit',
  'delayed',
  'delivery_failed',
  'delivered',
  'cancelled',
];

/// Once an order reaches one of these it can never move again.
const List<String> kTerminalStatuses = ['delivered', 'cancelled'];

/// Not terminal, but not progressing either — parked until a dispatcher acts.
const List<String> kAwaitingDispatcherStatuses = ['delivery_failed'];

/// The longest failure or delay reason that may be stored.
const int kMaxReasonLength = 500;

const String kActorDispatcher = 'dispatcher';
const String kActorRider = 'rider';

/// Dispatcher authority. Present so the cross-contract test can compare the
/// whole matrix; the Rider app never performs these itself.
const Map<String, List<String>> kDispatcherTransitions = {
  'pending_dispatch': ['assigned', 'cancelled'],
  'assigned': ['loading', 'cancelled'],
  'loading': ['in_transit', 'cancelled'],
  'in_transit': ['cancelled'],
  'delayed': ['cancelled'],
  // Recovery returns the order to the dispatch queue (server callable
  // requeueFailedOrder); it is assigned again only once fully reserved.
  'delivery_failed': ['pending_dispatch', 'cancelled'],
  'delivered': [],
  'cancelled': [],
};

/// Assigned-rider authority. The rider never starts loading or transit —
/// dispatch hands them an order that is already in transit.
const Map<String, List<String>> kRiderTransitions = {
  'pending_dispatch': [],
  'assigned': [],
  'loading': [],
  'in_transit': ['delayed', 'delivered', 'delivery_failed'],
  // Delayed is NOT completed directly: resume (in transit) first. Proof and
  // completion are accepted only in transit (server callable + rules).
  'delayed': ['in_transit', 'delivery_failed'],
  // A rider reports a failure and stops there. Retrying or reassigning is the
  // dispatcher's decision.
  'delivery_failed': [],
  'delivered': [],
  'cancelled': [],
};

/// Display labels. Stored keys are never renamed, only presented.
const Map<String, String> kStatusLabels = {
  'pending_dispatch': 'Pending Dispatch',
  'assigned': 'Assigned',
  'loading': 'Loading',
  'in_transit': 'In Transit',
  'delayed': 'Delayed',
  'delivery_failed': 'Delivery Failed',
  'delivered': 'Delivered',
  'cancelled': 'Cancelled',
};

/// A rejected transition. [code] is stable; [message] is written for display.
class WorkflowException implements Exception {
  const WorkflowException(this.code, this.message);

  final String code;
  final String message;

  @override
  String toString() => 'WorkflowException($code): $message';
}

/// Formatting-only normalization: trim, lowercase, fold hyphens/spaces to
/// underscores. Deliberately does NOT map unknown values onto canonical ones —
/// an unrecognised status returns null rather than being quietly rewritten.
String? normalizeStatus(Object? value) {
  if (value is! String) return null;
  final key = value.trim().toLowerCase().replaceAll(RegExp(r'[-\s]+'), '_');
  return kOrderStatuses.contains(key) ? key : null;
}

bool isKnownStatus(Object? value) => normalizeStatus(value) != null;

bool isTerminalStatus(Object? value) {
  final key = normalizeStatus(value);
  return key != null && kTerminalStatuses.contains(key);
}

/// The statuses [actor] may move [fromStatus] to. Always a list.
List<String> allowedTransitions(String actor, Object? fromStatus) {
  final table = actor == kActorDispatcher
      ? kDispatcherTransitions
      : actor == kActorRider
          ? kRiderTransitions
          : null;
  final from = normalizeStatus(fromStatus);
  if (table == null || from == null) return const [];
  return table[from] ?? const [];
}

/// The outcome of a transition check.
class TransitionResult {
  const TransitionResult.ok()
      : allowed = true,
        code = null,
        message = null;
  const TransitionResult.denied(this.code, this.message) : allowed = false;

  final bool allowed;
  final String? code;
  final String? message;
}

/// Whether [actor] may move an order from [fromStatus] to [toStatus].
///
/// Same-status writes are rejected: a status change that changes nothing is not
/// a lifecycle event.
TransitionResult canTransition(String actor, Object? fromStatus, Object? toStatus) {
  if (actor != kActorDispatcher && actor != kActorRider) {
    return const TransitionResult.denied('unknown-actor', 'Unknown actor.');
  }
  final from = normalizeStatus(fromStatus);
  if (from == null) {
    return const TransitionResult.denied(
        'unknown-from-status', "This delivery's current status is not recognised.");
  }
  final to = normalizeStatus(toStatus);
  if (to == null) {
    return const TransitionResult.denied(
        'unknown-to-status', 'That is not a valid delivery status.');
  }
  if (kTerminalStatuses.contains(from)) {
    return TransitionResult.denied('terminal-status',
        'This delivery is already ${kStatusLabels[from]!.toLowerCase()} and cannot change.');
  }
  if (from == to) {
    return const TransitionResult.denied(
        'same-status', 'This delivery is already in this status.');
  }
  final table = actor == kActorDispatcher ? kDispatcherTransitions : kRiderTransitions;
  if (!(table[from] ?? const []).contains(to)) {
    return TransitionResult.denied('transition-not-allowed',
        'A $actor cannot move a delivery from ${kStatusLabels[from]} to ${kStatusLabels[to]}.');
  }
  return const TransitionResult.ok();
}

/// [canTransition], as an assertion.
String assertTransition(String actor, Object? fromStatus, Object? toStatus) {
  final result = canTransition(actor, fromStatus, toStatus);
  if (!result.allowed) {
    throw WorkflowException(result.code!, result.message!);
  }
  return normalizeStatus(toStatus)!;
}

/// Display label for a canonical status; falls back to the raw value.
String statusLabel(Object? value) {
  final key = normalizeStatus(value);
  return key == null ? (value?.toString() ?? '') : kStatusLabels[key]!;
}

/// Parked, waiting for a dispatcher — not finished, not progressing.
bool isAwaitingDispatcher(Object? value) {
  final key = normalizeStatus(value);
  return key != null && kAwaitingDispatcherStatuses.contains(key);
}

/// The outcome of validating a free-text reason.
class ReasonResult {
  const ReasonResult.ok(this.value)
      : valid = true,
        code = null,
        message = null;
  const ReasonResult.invalid(this.code, this.message)
      : valid = false,
        value = '';

  final bool valid;
  final String value;
  final String? code;
  final String? message;
}

/// The shortest reason accepted once trimmed. Mirrors MIN_REASON_LENGTH in
/// functions/src/policy.js, orderWorkflow.js and firestore.rules.
const int kMinReasonLength = 4;

final RegExp _letterRun = RegExp(r'\p{L}+', unicode: true);
final RegExp _whitespace = RegExp(r'\s', unicode: true);
final RegExp _vowel = RegExp(r'[aeiouy]', caseSensitive: false);

/// Why a trimmed, non-empty reason is not a description, or null when it is.
/// Identical to reasonProblem() in functions/src/policy.js and orderWorkflow.js:
/// at least [kMinReasonLength] characters; at least 3 letters, making up at
/// least a third of the non-space characters; a word of 2+ letters with a
/// vowel; not one character repeated.
String? reasonProblem(String trimmed) {
  if (trimmed.length < kMinReasonLength) return 'reason-too-short';
  final words = _letterRun.allMatches(trimmed).map((m) => m.group(0)!).toList();
  final letters = words.fold<int>(0, (sum, w) => sum + w.length);
  final nonSpace = trimmed.replaceAll(_whitespace, '');
  if (letters < 3 || letters * 3 < nonSpace.length) return 'reason-not-descriptive';
  // Accented vowels count: strip the accent the way NFD + [aeiouy] does on the web.
  final hasWord = words.any((w) => w.length >= 2 && _vowel.hasMatch(_baseLetters(w)));
  if (!hasWord) return 'reason-not-descriptive';
  if (nonSpace.toLowerCase().split('').toSet().length < 2) return 'reason-not-descriptive';
  return null;
}

String _baseLetters(String word) {
  const accented = 'áàâäãåéèêëíìîïóòôöõúùûüýÿÁÀÂÄÃÅÉÈÊËÍÌÎÏÓÒÔÖÕÚÙÛÜÝŸ';
  const plain = 'aaaaaaeeeeiiiiooooouuuuyyAAAAAAEEEEIIIIOOOOOUUUUYY';
  final out = StringBuffer();
  for (final ch in word.split('')) {
    final i = accented.indexOf(ch);
    out.write(i >= 0 ? plain[i] : ch);
  }
  return out.toString();
}

/// Present, a real description once trimmed, and bounded — the same rule
/// every reason field in this workflow uses, and the one the server and
/// firestore.rules enforce. Messages match the server's word for word.
ReasonResult validateReason(Object? value, {String label = 'reason'}) {
  final trimmed = value is String ? value.trim() : '';
  if (trimmed.isEmpty) {
    return ReasonResult.invalid('reason-required', 'Please give a $label.');
  }
  if (trimmed.length > kMaxReasonLength) {
    return ReasonResult.invalid('reason-too-long',
        'Please keep the $label under $kMaxReasonLength characters.');
  }
  final problem = reasonProblem(trimmed);
  if (problem != null) {
    return ReasonResult.invalid(
        problem,
        problem == 'reason-too-short'
            ? 'Please describe the $label in a few words.'
            : 'Please describe the $label in words. Numbers, symbols or random letters alone are not accepted.');
  }
  return ReasonResult.ok(trimmed);
}
