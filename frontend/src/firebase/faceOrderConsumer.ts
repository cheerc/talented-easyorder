import type { Firestore } from 'firebase/firestore';
import type { CommandReceipt, CommandResult } from '../domain/cloudCommands';
import {
  FACE_EVENT_SETTLE_MS,
  FACE_EVENT_TTL_MS,
  computeFaceStudentFingerprint,
  decideFaceOrder,
  estimateServerTime,
  faceCommandIds,
  formatTaipeiDate,
  verifyFaceOrderReceipt,
  type FaceEventState,
  type FaceOrderEventClaim,
  type FaceOrderEventRecord,
  type FaceReceiptVerificationReason,
  type FaceResultCode,
  type FaceServerClockAnchor,
  type FaceServerTimeEstimate,
  type FaceStationRecord,
} from '../domain/faceBridge';
import {
  createCloudOrderRepository,
  type CloudOrderRepositoryOptions,
  type CreateCloudOrderInput,
} from './cloudOrderRepository';
import {
  FaceBridgeRepositoryError,
  createFaceBridgeRepository,
  type FaceEventPageCursor,
  type SubscribePendingEventsInput,
} from './faceBridgeRepository';

export interface FaceOrderConsumerScope {
  uid: string;
  leaseEpoch: number;
  datasetId: string;
}

export interface FaceOrderConsumerHooks {
  /** Synchronization point after initial precheck reads and before the durable claim transaction. */
  afterPrechecksBeforeClaim?: (eventId: string) => Promise<void> | void;
  /** Synchronization point after durable claim succeeds and before the final server-only rereads. */
  afterClaimBeforeFinalCheck?: (eventId: string) => Promise<void> | void;
  /** Test seam wrapping the single `createOrder` call for in-flight pauses or failure injection. */
  wrapCreateOrder?: (
    call: (input: CreateCloudOrderInput) => Promise<CommandResult>,
    input: CreateCloudOrderInput,
  ) => Promise<CommandResult>;
  /** Test seam wrapping `readCommand` for synthetic receipt verification negative tests. */
  wrapReadCommand?: (
    call: (commandId: string) => Promise<CommandReceipt | null>,
    commandId: string,
  ) => Promise<CommandReceipt | null>;
}

export interface FaceOrderConsumerOptions extends CloudOrderRepositoryOptions {
  scope: FaceOrderConsumerScope;
  monotonicNow?: () => number;
  isOnline?: () => boolean;
  hasBlockingRecovery?: () => boolean;
  holdsWebLock?: () => boolean;
  isStopped?: () => boolean;
  initialClockAnchor?: FaceServerClockAnchor | null;
  hooks?: FaceOrderConsumerHooks;
}

export type ProcessFaceEventOutcome =
  | {
      status: 'accepted';
      eventId: string;
      commandId: string;
      transactionId: string;
      wroteResult: boolean;
    }
  | {
      status: 'rejected';
      eventId: string;
      code: Exclude<FaceResultCode, 'ORDERED' | 'OUTCOME_UNKNOWN'>;
      wroteResult: boolean;
    }
  | {
      status: 'uncertain';
      eventId: string;
      wroteResult: boolean;
    }
  | {
      status: 'waiting-settle';
      eventId: string;
    }
  | {
      status: 'receipt-mismatch';
      eventId: string;
      reason: FaceReceiptVerificationReason | 'RECEIPT_WITHOUT_CLAIM';
    }
  | {
      status: 'noop-final';
      eventId: string;
      state: FaceEventState | null;
      resultCode: FaceResultCode | null;
    }
  | {
      status: 'skipped-guard';
      eventId: string;
      reason: string;
    }
  | {
      status: 'deferred';
      eventId: string;
      reason: string;
      errorCode?: string;
    };

export type FaceSweepStepOutcome =
  | {
      status: 'completed';
      state: 'pending' | 'uncertain';
      fetched: number;
      processed: ProcessFaceEventOutcome[];
      nextCursor: FaceEventPageCursor | null;
      hasMore: boolean;
    }
  | {
      status: 'already-running';
    }
  | {
      status: 'quota-halted';
    }
  | {
      status: 'skipped-guard';
      reason: string;
    }
  | {
      status: 'error';
      state: 'pending' | 'uncertain';
      errorCode: string;
    };

export interface FaceOrderConsumer {
  readonly scope: Readonly<FaceOrderConsumerScope>;
  sendHeartbeat(): Promise<FaceStationRecord>;
  getClockAnchor(): FaceServerClockAnchor | null;
  getServerTimeEstimate(): FaceServerTimeEstimate | null;
  processEvent(event: FaceOrderEventRecord): Promise<ProcessFaceEventOutcome>;
  drainPendingPage(input: SubscribePendingEventsInput): Promise<{
    processed: ProcessFaceEventOutcome[];
    nextCursor: FaceEventPageCursor | null;
    hasMore: boolean;
  }>;
  runSweepStep(): Promise<FaceSweepStepOutcome>;
  isQuotaHalted(): boolean;
  stop(): void;
  isStopped(): boolean;
}

function defaultMonotonicNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function defaultIsOnline(): boolean {
  return typeof navigator === 'undefined' ? true : navigator.onLine !== false;
}

function extractErrorCode(error: unknown): string {
  if (error instanceof FaceBridgeRepositoryError) return error.code;
  if (error && typeof error === 'object' && 'code' in error) {
    const raw = String((error as { code?: unknown }).code);
    if (raw.includes('resource-exhausted')) return 'QUOTA_EXCEEDED';
    return raw;
  }
  return 'UNKNOWN_RESULT';
}

export function createFaceOrderConsumer(
  db: Firestore,
  options: FaceOrderConsumerOptions,
): FaceOrderConsumer {
  const scope: Readonly<FaceOrderConsumerScope> = Object.freeze({ ...options.scope });
  const monotonicNow = options.monotonicNow ?? defaultMonotonicNow;
  const isOnline = options.isOnline ?? defaultIsOnline;
  // Fail closed when callers omit guard callbacks: never heartbeat or dispatch without an explicit
  // Web Lock holder check and explicit confirmation that recovery is not blocking new dispatches.
  const hasBlockingRecovery = options.hasBlockingRecovery ?? (() => true);
  const holdsWebLock = options.holdsWebLock ?? (() => false);
  const hooks = options.hooks;

  const repoOptions = options.currentUser ? { currentUser: options.currentUser } : {};
  const bridgeRepo = createFaceBridgeRepository(db, repoOptions);
  const orderRepo = createCloudOrderRepository(db, {
    ...(options.currentUser ? { currentUser: options.currentUser } : {}),
    ...(options.pendingJournal ? { pendingJournal: options.pendingJournal } : {}),
    ...(options.recoveryReader ? { recoveryReader: options.recoveryReader } : {}),
  });

  let stopped = false;
  let clockAnchor: FaceServerClockAnchor | null = options.initialClockAnchor ?? null;
  let quotaHalted = false;
  let sweepInFlight = false;
  let nextSweepState: 'pending' | 'uncertain' = 'pending';
  const sweepCursors: Record<'pending' | 'uncertain', FaceEventPageCursor | null> = {
    pending: null,
    uncertain: null,
  };
  const inFlightByEventId = new Map<string, Promise<ProcessFaceEventOutcome>>();

  function isStopped(): boolean {
    return stopped || options.isStopped?.() === true;
  }

  function checkActiveGuard(): string | null {
    if (isStopped()) return 'STOPPED';
    if (!isOnline()) return 'OFFLINE';
    if (!holdsWebLock()) return 'NO_WEB_LOCK';
    return null;
  }

  function getServerTimeEstimate(): FaceServerTimeEstimate | null {
    return estimateServerTime(clockAnchor, monotonicNow(), scope.leaseEpoch);
  }

  async function readReceipt(commandId: string): Promise<CommandReceipt | null> {
    const baseCall = (id: string) => orderRepo.readCommand(id);
    return hooks?.wrapReadCommand ? hooks.wrapReadCommand(baseCall, commandId) : baseCall(commandId);
  }

  async function sendHeartbeat(): Promise<FaceStationRecord> {
    const guard = checkActiveGuard();
    if (guard) {
      throw new FaceBridgeRepositoryError(
        guard === 'OFFLINE' ? 'OFFLINE' : 'LEASE_LOST',
        '工作站消費端目前未處於可寫入心跳的狀態',
      );
    }
    // Capture monotonic time BEFORE starting the server write/read so elapsed time is a conservative upper bound (Spec §3.5 step 2).
    const monotonicBeforeRequestMs = monotonicNow();
    const station = await bridgeRepo.writeHeartbeat(scope.leaseEpoch);
    if (!isStopped()) {
      clockAnchor = {
        serverHeartbeatAtMs: station.heartbeatAtMs,
        monotonicBeforeRequestMs,
        leaseEpoch: station.leaseEpoch,
      };
    }
    return station;
  }

  async function reconcileClaimedEvent(
    event: FaceOrderEventRecord,
    claim: FaceOrderEventClaim,
    expectedCommandId: string,
    expectedTransactionId: string,
    receipt: CommandReceipt | null,
    reconcileOptions: { markUncertainImmediately: boolean },
  ): Promise<ProcessFaceEventOutcome> {
    const guard = checkActiveGuard();
    if (guard) {
      return { status: 'skipped-guard', eventId: event.eventId, reason: guard };
    }

    if (receipt !== null) {
      let recoveryCtx: { uid: string; datasetId: string; leaseEpoch: number; maintenance: boolean };
      try {
        recoveryCtx = await orderRepo.getPendingRecoveryContext(scope.leaseEpoch);
      } catch (error) {
        return {
          status: 'deferred',
          eventId: event.eventId,
          reason: 'RECONCILE_SCOPE_READ_FAILED',
          errorCode: extractErrorCode(error),
        };
      }
      if (recoveryCtx.uid !== scope.uid
        || recoveryCtx.leaseEpoch !== scope.leaseEpoch
        || recoveryCtx.datasetId !== scope.datasetId) {
        return { status: 'deferred', eventId: event.eventId, reason: 'SCOPE_MISMATCH' };
      }

      const verification = await verifyFaceOrderReceipt({
        event,
        claim,
        receipt,
        expectedCommandId,
        expectedTransactionId,
        currentDatasetId: recoveryCtx.datasetId,
      });
      if (!verification.ok) {
        return { status: 'receipt-mismatch', eventId: event.eventId, reason: verification.reason };
      }

      const preWriteGuard = checkActiveGuard();
      if (preWriteGuard) {
        return { status: 'skipped-guard', eventId: event.eventId, reason: preWriteGuard };
      }

      try {
        const writeOutcome = await bridgeRepo.writeEventResult({
          eventId: event.eventId,
          leaseEpoch: scope.leaseEpoch,
          state: 'accepted',
          code: 'ORDERED',
          commandId: verification.commandId,
          transactionId: verification.transactionId,
        });
        if (writeOutcome.status === 'written') {
          return {
            status: 'accepted',
            eventId: event.eventId,
            commandId: verification.commandId,
            transactionId: verification.transactionId,
            wroteResult: true,
          };
        }
        if (writeOutcome.status === 'already-final' && writeOutcome.event.state === 'accepted') {
          return {
            status: 'accepted',
            eventId: event.eventId,
            commandId: verification.commandId,
            transactionId: verification.transactionId,
            wroteResult: false,
          };
        }
        return {
          status: 'noop-final',
          eventId: event.eventId,
          state: writeOutcome.status === 'not-found' ? null : writeOutcome.event.state,
          resultCode: writeOutcome.status === 'not-found' ? null : (writeOutcome.event.result?.code ?? null),
        };
      } catch (error) {
        return {
          status: 'deferred',
          eventId: event.eventId,
          reason: 'ACCEPTED_WRITE_FAILED',
          errorCode: extractErrorCode(error),
        };
      }
    }

    // No receipt found on server for a claimed event: NEVER write terminal negative (rejected / EXPIRED).
    if (event.state === 'uncertain') {
      return { status: 'uncertain', eventId: event.eventId, wroteResult: false };
    }

    const serverTime = getServerTimeEstimate();
    const pastSettleWindow = serverTime !== null
      && (serverTime.estimatedServerNowMs - claim.claimedAtMs) >= FACE_EVENT_SETTLE_MS;

    if (!reconcileOptions.markUncertainImmediately && !pastSettleWindow) {
      return { status: 'waiting-settle', eventId: event.eventId };
    }

    const preUncertainGuard = checkActiveGuard();
    if (preUncertainGuard) {
      return { status: 'skipped-guard', eventId: event.eventId, reason: preUncertainGuard };
    }

    try {
      const writeOutcome = await bridgeRepo.writeEventResult({
        eventId: event.eventId,
        leaseEpoch: scope.leaseEpoch,
        state: 'uncertain',
        code: 'OUTCOME_UNKNOWN',
        commandId: null,
        transactionId: null,
      });
      if (writeOutcome.status === 'written') {
        return { status: 'uncertain', eventId: event.eventId, wroteResult: true };
      }
      if (writeOutcome.status === 'already-uncertain') {
        return { status: 'uncertain', eventId: event.eventId, wroteResult: false };
      }
      if (writeOutcome.status === 'already-final' && writeOutcome.event.state === 'accepted') {
        return {
          status: 'accepted',
          eventId: event.eventId,
          commandId: expectedCommandId,
          transactionId: expectedTransactionId,
          wroteResult: false,
        };
      }
      return {
        status: 'noop-final',
        eventId: event.eventId,
        state: writeOutcome.status === 'not-found' ? null : writeOutcome.event.state,
        resultCode: writeOutcome.status === 'not-found' ? null : (writeOutcome.event.result?.code ?? null),
      };
    } catch (error) {
      return {
        status: 'deferred',
        eventId: event.eventId,
        reason: 'UNCERTAIN_WRITE_FAILED',
        errorCode: extractErrorCode(error),
      };
    }
  }

  async function reconcileFromServerAfterConflict(
    eventId: string,
    expectedCommandId: string,
    expectedTransactionId: string,
    fallbackReason: string,
    fallbackErrorCode?: string,
  ): Promise<ProcessFaceEventOutcome> {
    let latestEvent: FaceOrderEventRecord | null;
    try {
      latestEvent = await bridgeRepo.readOrderEvent(eventId);
    } catch (readErr) {
      return {
        status: 'deferred',
        eventId,
        reason: fallbackReason,
        errorCode: extractErrorCode(readErr),
      };
    }
    if (!latestEvent) {
      return { status: 'noop-final', eventId, state: null, resultCode: null };
    }
    if (latestEvent.state === 'accepted' || latestEvent.state === 'rejected') {
      return {
        status: 'noop-final',
        eventId,
        state: latestEvent.state,
        resultCode: latestEvent.result?.code ?? null,
      };
    }
    if (latestEvent.claim !== null) {
      let receipt: CommandReceipt | null;
      try {
        receipt = await readReceipt(expectedCommandId);
      } catch (readErr) {
        return {
          status: 'deferred',
          eventId,
          reason: 'RECEIPT_READ_FAILED',
          errorCode: extractErrorCode(readErr),
        };
      }
      return reconcileClaimedEvent(
        latestEvent,
        latestEvent.claim,
        expectedCommandId,
        expectedTransactionId,
        receipt,
        { markUncertainImmediately: false },
      );
    }
    return {
      status: 'deferred',
      eventId,
      reason: fallbackReason,
      ...(fallbackErrorCode ? { errorCode: fallbackErrorCode } : {}),
    };
  }

  async function rejectUnclaimedEvent(
    event: FaceOrderEventRecord,
    code: Exclude<FaceResultCode, 'ORDERED' | 'OUTCOME_UNKNOWN'>,
    expectedCommandId: string,
    expectedTransactionId: string,
  ): Promise<ProcessFaceEventOutcome> {
    const guard = checkActiveGuard();
    if (guard) {
      return { status: 'skipped-guard', eventId: event.eventId, reason: guard };
    }
    try {
      const writeOutcome = await bridgeRepo.writeEventResult({
        eventId: event.eventId,
        leaseEpoch: scope.leaseEpoch,
        state: 'rejected',
        code,
        commandId: null,
        transactionId: null,
      });
      if (writeOutcome.status === 'written') {
        return { status: 'rejected', eventId: event.eventId, code, wroteResult: true };
      }
      if (writeOutcome.status === 'conflict-claimed') {
        // Another consumer claimed this event concurrently: never reject, only reconcile!
        let receipt: CommandReceipt | null;
        try {
          receipt = await readReceipt(expectedCommandId);
        } catch (readErr) {
          return {
            status: 'deferred',
            eventId: event.eventId,
            reason: 'RECEIPT_READ_FAILED',
            errorCode: extractErrorCode(readErr),
          };
        }
        return reconcileClaimedEvent(
          writeOutcome.event,
          writeOutcome.event.claim!,
          expectedCommandId,
          expectedTransactionId,
          receipt,
          { markUncertainImmediately: false },
        );
      }
      if (writeOutcome.status === 'already-final') {
        return {
          status: 'noop-final',
          eventId: event.eventId,
          state: writeOutcome.event.state,
          resultCode: writeOutcome.event.result?.code ?? null,
        };
      }
      return { status: 'noop-final', eventId: event.eventId, state: null, resultCode: null };
    } catch (error) {
      const errCode = extractErrorCode(error);
      return reconcileFromServerAfterConflict(
        event.eventId,
        expectedCommandId,
        expectedTransactionId,
        code === 'EXPIRED' ? 'EXPIRED_WRITE_DENIED' : 'REJECT_WRITE_FAILED',
        errCode,
      );
    }
  }

  async function processEventInternal(initialEvent: FaceOrderEventRecord): Promise<ProcessFaceEventOutcome> {
    if (initialEvent.state === 'accepted' || initialEvent.state === 'rejected') {
      return {
        status: 'noop-final',
        eventId: initialEvent.eventId,
        state: initialEvent.state,
        resultCode: initialEvent.result?.code ?? null,
      };
    }

    const initialGuard = checkActiveGuard();
    if (initialGuard) {
      return { status: 'skipped-guard', eventId: initialEvent.eventId, reason: initialGuard };
    }

    // Step 1: Derive fixed UUIDv5 IDs and read server receipt first (Spec §3.5 step 1).
    const { commandId, transactionId } = await faceCommandIds(initialEvent.eventId);
    let existingReceipt: CommandReceipt | null;
    try {
      existingReceipt = await readReceipt(commandId);
    } catch (error) {
      // Never treat a failed receipt read as "not charged" — never dispatch or write negative.
      return {
        status: 'deferred',
        eventId: initialEvent.eventId,
        reason: 'RECEIPT_READ_FAILED',
        errorCode: extractErrorCode(error),
      };
    }

    // Any already-claimed event may ONLY be reconciled, never dispatched or rejected.
    if (initialEvent.claim !== null) {
      return reconcileClaimedEvent(
        initialEvent,
        initialEvent.claim,
        commandId,
        transactionId,
        existingReceipt,
        { markUncertainImmediately: false },
      );
    }

    // If a receipt already exists even though caller passed an unclaimed snapshot, re-read server event first.
    if (existingReceipt !== null) {
      let latest: FaceOrderEventRecord | null;
      try {
        latest = await bridgeRepo.readOrderEvent(initialEvent.eventId);
      } catch (error) {
        return {
          status: 'deferred',
          eventId: initialEvent.eventId,
          reason: 'EVENT_REREAD_FAILED',
          errorCode: extractErrorCode(error),
        };
      }
      if (!latest) {
        return { status: 'noop-final', eventId: initialEvent.eventId, state: null, resultCode: null };
      }
      if (latest.state === 'accepted' || latest.state === 'rejected') {
        return {
          status: 'noop-final',
          eventId: initialEvent.eventId,
          state: latest.state,
          resultCode: latest.result?.code ?? null,
        };
      }
      if (latest.claim !== null) {
        return reconcileClaimedEvent(
          latest,
          latest.claim,
          commandId,
          transactionId,
          existingReceipt,
          { markUncertainImmediately: false },
        );
      }
      // Spec §3.5: without a durable claim, a receipt cannot promote the event to accepted.
      return {
        status: 'receipt-mismatch',
        eventId: initialEvent.eventId,
        reason: 'RECEIPT_WITHOUT_CLAIM',
      };
    }

    // Step 2: Check conservative server clock upper bound, TTL, and server Taipei today.
    const serverTime = getServerTimeEstimate();
    if (serverTime === null) {
      return { status: 'deferred', eventId: initialEvent.eventId, reason: 'SERVER_TIME_UNAVAILABLE' };
    }
    const ageMs = serverTime.estimatedServerNowMs - initialEvent.createdAtMs;
    if (ageMs > FACE_EVENT_TTL_MS) {
      return rejectUnclaimedEvent(initialEvent, 'EXPIRED', commandId, transactionId);
    }
    if (formatTaipeiDate(initialEvent.createdAtMs) !== serverTime.taipeiDate) {
      return { status: 'deferred', eventId: initialEvent.eventId, reason: 'EVENT_TOO_OLD_PENDING_SERVER_EXPIRY' };
    }

    // Step 3: Server-only precondition reads (binding, device -> head, day, student -> studentDayOrders AFTER student).
    let binding;
    let device;
    try {
      [binding, device] = await Promise.all([
        bridgeRepo.readBinding(initialEvent.enrollmentId),
        bridgeRepo.readDevice(initialEvent.deviceUid),
      ]);
    } catch (error) {
      return {
        status: 'deferred',
        eventId: initialEvent.eventId,
        reason: 'PRECHECK_READ_FAILED',
        errorCode: extractErrorCode(error),
      };
    }

    const earlyDeviceBindingCheck = decideFaceOrder({
      event: initialEvent,
      device,
      binding,
      day: { status: 'open', revision: 1, menu: { businessDate: serverTime.taipeiDate, price: 1, revision: 1 } },
      student: binding?.studentId
        ? { studentId: binding.studentId, status: 'active', revision: 1, openingBalance: { asOfDate: serverTime.taipeiDate } }
        : null,
      studentDayTransactions: [],
      serverTime,
    });
    if (earlyDeviceBindingCheck.kind === 'reject') {
      return rejectUnclaimedEvent(initialEvent, earlyDeviceBindingCheck.code, commandId, transactionId);
    }
    if (earlyDeviceBindingCheck.kind === 'wait') {
      return { status: 'deferred', eventId: initialEvent.eventId, reason: earlyDeviceBindingCheck.reason };
    }

    let head;
    let day;
    let student;
    try {
      [head, day, student] = await Promise.all([
        bridgeRepo.readDataHeadForFaceOrder(),
        bridgeRepo.readDayForFaceOrder(serverTime.taipeiDate),
        bridgeRepo.readStudentForFaceOrder(binding!.studentId!),
      ]);
    } catch (error) {
      return {
        status: 'deferred',
        eventId: initialEvent.eventId,
        reason: 'PRECHECK_READ_FAILED',
        errorCode: extractErrorCode(error),
      };
    }

    if (head.maintenance) {
      return { status: 'deferred', eventId: initialEvent.eventId, reason: 'MAINTENANCE' };
    }
    if (head.datasetId !== scope.datasetId) {
      return { status: 'deferred', eventId: initialEvent.eventId, reason: 'DATASET_MISMATCH' };
    }

    const preOrdersDecision = decideFaceOrder({
      event: initialEvent,
      device,
      binding,
      day,
      student,
      studentDayTransactions: null,
      serverTime,
      goLiveDate: head.goLiveDate,
    });
    if (preOrdersDecision.kind === 'reject') {
      return rejectUnclaimedEvent(initialEvent, preOrdersDecision.code, commandId, transactionId);
    }

    // Spec §3.5 step 3: Query today's student transactions ONLY AFTER reading student revision.
    let studentOrders;
    try {
      studentOrders = await bridgeRepo.readStudentDayOrders(student!.studentId, serverTime.taipeiDate);
    } catch (error) {
      return {
        status: 'deferred',
        eventId: initialEvent.eventId,
        reason: 'PRECHECK_READ_FAILED',
        errorCode: extractErrorCode(error),
      };
    }

    const decision = decideFaceOrder({
      event: initialEvent,
      device,
      binding,
      day,
      student,
      studentDayTransactions: studentOrders.transactions,
      studentDayTransactionsOverflow: studentOrders.overflow,
      serverTime,
      goLiveDate: head.goLiveDate,
    });
    if (decision.kind === 'reject') {
      return rejectUnclaimedEvent(initialEvent, decision.code, commandId, transactionId);
    }
    if (decision.kind === 'wait') {
      return { status: 'deferred', eventId: initialEvent.eventId, reason: decision.reason };
    }

    // Step 4: Pre-claim hook, startup guards, and single-attempt durable claim transaction.
    if (hooks?.afterPrechecksBeforeClaim) {
      await hooks.afterPrechecksBeforeClaim(initialEvent.eventId);
    }

    const preClaimGuard = checkActiveGuard();
    if (preClaimGuard) {
      return { status: 'skipped-guard', eventId: initialEvent.eventId, reason: preClaimGuard };
    }
    if (hasBlockingRecovery()) {
      return { status: 'skipped-guard', eventId: initialEvent.eventId, reason: 'BLOCKING_RECOVERY' };
    }
    const preClaimTime = getServerTimeEstimate();
    if (!preClaimTime
      || preClaimTime.taipeiDate !== decision.dayId
      || (preClaimTime.estimatedServerNowMs - initialEvent.createdAtMs) > FACE_EVENT_TTL_MS) {
      return { status: 'deferred', eventId: initialEvent.eventId, reason: 'TTL_EXPIRED_BEFORE_CLAIM' };
    }

    const studentFingerprint = await computeFaceStudentFingerprint(initialEvent.eventId, decision.studentId);

    let claimResult;
    try {
      claimResult = await bridgeRepo.claimOrderEvent({
        eventId: initialEvent.eventId,
        commandId,
        transactionId,
        studentFingerprint,
        bindingRevision: initialEvent.bindingRevision,
        datasetId: scope.datasetId,
        leaseEpoch: scope.leaseEpoch,
      });
    } catch (error) {
      // Never dispatch on claim error; only re-read server event to reconcile if a claim exists.
      return reconcileFromServerAfterConflict(
        initialEvent.eventId,
        commandId,
        transactionId,
        'CLAIM_FAILED',
        extractErrorCode(error),
      );
    }

    if (claimResult.status === 'already-claimed') {
      // Another runner already claimed: NEVER dispatch, only reconcile!
      let receipt: CommandReceipt | null;
      try {
        receipt = await readReceipt(commandId);
      } catch (error) {
        return {
          status: 'deferred',
          eventId: initialEvent.eventId,
          reason: 'RECEIPT_READ_FAILED',
          errorCode: extractErrorCode(error),
        };
      }
      return reconcileClaimedEvent(
        claimResult.event,
        claimResult.event.claim!,
        commandId,
        transactionId,
        receipt,
        { markUncertainImmediately: false },
      );
    }
    if (claimResult.status === 'already-final') {
      return {
        status: 'noop-final',
        eventId: initialEvent.eventId,
        state: claimResult.event.state,
        resultCode: claimResult.event.result?.code ?? null,
      };
    }
    if (claimResult.status === 'not-found') {
      return { status: 'noop-final', eventId: initialEvent.eventId, state: null, resultCode: null };
    }

    // Only THIS server-confirmed fresh claim transaction grants one-shot dispatch authority.
    const claimedAtEstimateMs = getServerTimeEstimate()?.estimatedServerNowMs ?? preClaimTime.estimatedServerNowMs;
    const localClaim: FaceOrderEventClaim = {
      commandId,
      transactionId,
      studentFingerprint,
      bindingRevision: initialEvent.bindingRevision,
      datasetId: scope.datasetId,
      leaseEpoch: scope.leaseEpoch,
      claimedAtIso: new Date(claimedAtEstimateMs).toISOString(),
      claimedAtMs: claimedAtEstimateMs,
    };
    const claimedEventView: FaceOrderEventRecord = {
      ...initialEvent,
      claim: localClaim,
    };

    // Step 5: Post-claim pause hook, final server-only parallel rereads, synchronous guards, and ONE createOrder call.
    if (hooks?.afterClaimBeforeFinalCheck) {
      await hooks.afterClaimBeforeFinalCheck(initialEvent.eventId);
    }

    const preFinalReadGuard = checkActiveGuard();
    if (preFinalReadGuard) {
      return { status: 'skipped-guard', eventId: initialEvent.eventId, reason: preFinalReadGuard };
    }

    let freshDevice;
    let freshBinding;
    let freshRecoveryCtx;
    try {
      [freshDevice, freshBinding, freshRecoveryCtx] = await Promise.all([
        bridgeRepo.readDevice(initialEvent.deviceUid),
        bridgeRepo.readBinding(initialEvent.enrollmentId),
        orderRepo.getPendingRecoveryContext(scope.leaseEpoch),
      ]);
    } catch (error) {
      return {
        status: 'deferred',
        eventId: initialEvent.eventId,
        reason: 'FINAL_CHECK_READ_FAILED',
        errorCode: extractErrorCode(error),
      };
    }

    // ---- SYNCHRONOUS GUARDS IMMEDIATELY BEFORE createOrder (ZERO await between here and createOrder!) ----
    const finalActiveGuard = checkActiveGuard();
    if (finalActiveGuard) {
      return { status: 'skipped-guard', eventId: initialEvent.eventId, reason: finalActiveGuard };
    }
    if (hasBlockingRecovery()) {
      return { status: 'skipped-guard', eventId: initialEvent.eventId, reason: 'BLOCKING_RECOVERY' };
    }
    if (freshRecoveryCtx.uid !== scope.uid
      || freshRecoveryCtx.leaseEpoch !== scope.leaseEpoch
      || freshRecoveryCtx.datasetId !== scope.datasetId
      || freshRecoveryCtx.maintenance) {
      return { status: 'deferred', eventId: initialEvent.eventId, reason: 'FINAL_SCOPE_MISMATCH' };
    }

    const finalServerTime = getServerTimeEstimate();
    const finalBindingValid = freshDevice !== null
      && freshDevice.active === true
      && freshDevice.uid === initialEvent.deviceUid
      && freshBinding !== null
      && freshBinding.state === 'bound'
      && freshBinding.deviceUid === initialEvent.deviceUid
      && freshBinding.studentId === decision.studentId
      && freshBinding.bindingRevision === initialEvent.bindingRevision
      && freshBinding.faceRevision === initialEvent.faceRevision
      && finalServerTime !== null
      && finalServerTime.taipeiDate === decision.dayId
      && (finalServerTime.estimatedServerNowMs - initialEvent.createdAtMs) <= FACE_EVENT_TTL_MS;

    if (!finalBindingValid) {
      // Already claimed, final reread invalid: DO NOT call createOrder, never write terminal negative; mark uncertain.
      return reconcileClaimedEvent(
        claimedEventView,
        localClaim,
        commandId,
        transactionId,
        null,
        { markUncertainImmediately: true },
      );
    }

    const createOrderInput: CreateCloudOrderInput = {
      commandId,
      transactionId,
      leaseEpoch: scope.leaseEpoch,
      studentId: decision.studentId,
      dayId: decision.dayId,
      expectedStudentRevision: decision.expectedStudentRevision,
      expectedDayRevision: decision.expectedDayRevision,
      mealKind: 'bento',
      mealPrice: decision.mealPrice,
      paidAmount: 0,
      menuRevision: decision.menuRevision,
      otherItemName: null,
      note: decision.note,
    };

    const callCreateOrder = (input: CreateCloudOrderInput) => orderRepo.createOrder(input);
    let orderResult: CommandResult;
    try {
      orderResult = await (hooks?.wrapCreateOrder
        ? hooks.wrapCreateOrder(callCreateOrder, createOrderInput)
        : callCreateOrder(createOrderInput));
    } catch {
      orderResult = {
        ok: false,
        error: { code: 'UNKNOWN_RESULT', message: '建立刷臉訂餐命令時發生未預期錯誤' },
      };
    }

    // Step 6: Always verify via server receipt read before accepting; never write terminal negative after claim.
    const postDispatchGuard = checkActiveGuard();
    if (postDispatchGuard) {
      return { status: 'deferred', eventId: initialEvent.eventId, reason: postDispatchGuard };
    }

    let postReceipt: CommandReceipt | null;
    try {
      postReceipt = await readReceipt(commandId);
    } catch (error) {
      return {
        status: 'deferred',
        eventId: initialEvent.eventId,
        reason: 'POST_DISPATCH_RECEIPT_READ_FAILED',
        errorCode: extractErrorCode(error),
      };
    }

    if (postReceipt !== null) {
      return reconcileClaimedEvent(
        claimedEventView,
        localClaim,
        commandId,
        transactionId,
        postReceipt,
        { markUncertainImmediately: false },
      );
    }

    if (!orderResult.ok) {
      const code = orderResult.error.code;
      if (code === 'LEASE_LOST' || code === 'UNAUTHORIZED' || code === 'OFFLINE') {
        return { status: 'deferred', eventId: initialEvent.eventId, reason: code, errorCode: code };
      }
      if (code !== 'UNKNOWN_RESULT') {
        // Definite command rejection after claim (e.g. REVISION_CONFLICT, DAY_CLOSED): never retry, mark uncertain.
        return reconcileClaimedEvent(
          claimedEventView,
          localClaim,
          commandId,
          transactionId,
          null,
          { markUncertainImmediately: true },
        );
      }
    }

    // UNKNOWN_RESULT (or missing receipt after ok): respect settle window before marking uncertain.
    return reconcileClaimedEvent(
      claimedEventView,
      localClaim,
      commandId,
      transactionId,
      null,
      { markUncertainImmediately: false },
    );
  }

  function processEvent(event: FaceOrderEventRecord): Promise<ProcessFaceEventOutcome> {
    const existing = inFlightByEventId.get(event.eventId);
    if (existing) return existing;
    const promise = processEventInternal(event).finally(() => {
      inFlightByEventId.delete(event.eventId);
    });
    inFlightByEventId.set(event.eventId, promise);
    return promise;
  }

  async function drainPendingPage(input: SubscribePendingEventsInput): Promise<{
    processed: ProcessFaceEventOutcome[];
    nextCursor: FaceEventPageCursor | null;
    hasMore: boolean;
  }> {
    const page = await bridgeRepo.listPendingEventsPage(input);
    const processed: ProcessFaceEventOutcome[] = [];
    for (const event of page.events) {
      if (isStopped()) break;
      const outcome = await processEvent(event);
      processed.push(outcome);
      if (outcome.status === 'deferred' && outcome.errorCode === 'QUOTA_EXCEEDED') {
        quotaHalted = true;
        break;
      }
    }
    return {
      processed,
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
    };
  }

  async function runSweepStep(): Promise<FaceSweepStepOutcome> {
    if (quotaHalted) {
      return { status: 'quota-halted' };
    }
    if (sweepInFlight) {
      return { status: 'already-running' };
    }
    const guard = checkActiveGuard();
    if (guard) {
      return { status: 'skipped-guard', reason: guard };
    }

    sweepInFlight = true;
    const state = nextSweepState;
    nextSweepState = state === 'pending' ? 'uncertain' : 'pending';
    try {
      const page = await bridgeRepo.listSweepEventsPage({
        state,
        cursor: sweepCursors[state],
      });
      sweepCursors[state] = page.hasMore ? page.nextCursor : null;

      const processed: ProcessFaceEventOutcome[] = [];
      for (const event of page.events) {
        if (isStopped()) break;
        const outcome = await processEvent(event);
        processed.push(outcome);
        if (outcome.status === 'deferred' && outcome.errorCode === 'QUOTA_EXCEEDED') {
          quotaHalted = true;
          return { status: 'quota-halted' };
        }
      }
      return {
        status: 'completed',
        state,
        fetched: page.events.length,
        processed,
        nextCursor: sweepCursors[state],
        hasMore: page.hasMore,
      };
    } catch (error) {
      const errorCode = extractErrorCode(error);
      if (errorCode === 'QUOTA_EXCEEDED') {
        quotaHalted = true;
        return { status: 'quota-halted' };
      }
      return { status: 'error', state, errorCode };
    } finally {
      sweepInFlight = false;
    }
  }

  return {
    scope,
    sendHeartbeat,
    getClockAnchor: () => clockAnchor,
    getServerTimeEstimate,
    processEvent,
    drainPendingPage,
    runSweepStep,
    isQuotaHalted: () => quotaHalted,
    stop: () => {
      stopped = true;
    },
    isStopped,
  };
}
