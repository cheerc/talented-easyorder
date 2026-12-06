import type { Firestore } from 'firebase/firestore';
import type { CommandReceipt, CommandResult } from '../domain/cloudCommands';
import type {
  FaceEventState,
  FaceOrderEventRecord,
  FaceReceiptVerificationReason,
  FaceResultCode,
  FaceServerClockAnchor,
  FaceServerTimeEstimate,
  FaceStationRecord,
} from '../domain/faceBridge';
import type { CloudOrderRepositoryOptions, CreateCloudOrderInput } from './cloudOrderRepository';
import type { FaceEventPageCursor, SubscribePendingEventsInput } from './faceBridgeRepository';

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

export function createFaceOrderConsumer(
  db: Firestore,
  options: FaceOrderConsumerOptions,
): FaceOrderConsumer {
  void db;
  const scope: Readonly<FaceOrderConsumerScope> = Object.freeze({ ...options.scope });
  let stopped = false;
  return {
    scope,
    async sendHeartbeat() {
      throw new Error('Not implemented: P3 sendHeartbeat');
    },
    getClockAnchor() {
      return null;
    },
    getServerTimeEstimate() {
      return null;
    },
    async processEvent(event) {
      void event;
      throw new Error('Not implemented: P3 processEvent');
    },
    async drainPendingPage(input) {
      void input;
      throw new Error('Not implemented: P3 drainPendingPage');
    },
    async runSweepStep() {
      throw new Error('Not implemented: P3 runSweepStep');
    },
    isQuotaHalted() {
      return false;
    },
    stop() {
      stopped = true;
    },
    isStopped() {
      return stopped || options.isStopped?.() === true;
    },
  };
}
