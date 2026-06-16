import {
  Operation, OperationResult, BoardState, InverseOperation, ConflictResolution,
  CreateCardOp, UpdateCardOp, DeleteCardOp, MoveCardOp,
  CreateColumnOp, UpdateColumnOp, DeleteColumnOp, MoveColumnOp, UpdateBoardOp,
  Card, Column, Board, ID
} from './types';
import { IStore, InMemoryStore } from './store';
import { v4 as uuidv4 } from 'uuid';
import { compareOrderKeys, generateKeyBetween } from './fractional-indexing';

export function compareVersionVectors(
  a: Record<ID, number>,
  b: Record<ID, number>
): 'equal' | 'a_before_b' | 'b_before_a' | 'concurrent' {
  let aHasGreater = false;
  let bHasGreater = false;
  const allKeys = new Set([...Object.keys(a), ...Object.keys(b)]);

  for (const key of allKeys) {
    const av = a[key] ?? 0;
    const bv = b[key] ?? 0;
    if (av > bv) aHasGreater = true;
    if (bv > av) bHasGreater = true;
  }

  if (!aHasGreater && !bHasGreater) return 'equal';
  if (aHasGreater && !bHasGreater) return 'b_before_a';
  if (!aHasGreater && bHasGreater) return 'a_before_b';
  return 'concurrent';
}

export function mergeVersionVectors(
  a: Record<ID, number>,
  b: Record<ID, number>
): Record<ID, number> {
  const result: Record<ID, number> = { ...a };
  for (const [key, val] of Object.entries(b)) {
    result[key] = Math.max(result[key] ?? 0, val);
  }
  return result;
}

export function deepClone<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj));
}

export class OperationEngine {
  private store: IStore;

  constructor(store: IStore) {
    this.store = store;
  }

  private ensureBoardState(boardId: ID): BoardState {
    let state = this.store.getBoardState(boardId);
    if (!state) {
      const board = this.store.getBoard(boardId);
      if (!board) throw new Error(`Board ${boardId} not found`);
      const columns = this.store.getColumns(boardId);
      const cards = this.store.getCards(boardId);
      columns.sort((a, b) => compareOrderKeys(a.orderKey, b.orderKey) || a.id.localeCompare(b.id));
      cards.sort((a, b) => {
        const colCmp = a.columnId.localeCompare(b.columnId);
        if (colCmp !== 0) return colCmp;
        const ordCmp = compareOrderKeys(a.orderKey, b.orderKey);
        if (ordCmp !== 0) return ordCmp;
        return a.id.localeCompare(b.id);
      });
      state = {
        board: deepClone(board),
        columns,
        cards,
        lamportClock: 0,
        versionVector: {}
      };
      this.store.saveBoardState(boardId, state);
    } else {
      state.columns.sort((a, b) => compareOrderKeys(a.orderKey, b.orderKey) || a.id.localeCompare(b.id));
      state.cards.sort((a, b) => {
        const colCmp = a.columnId.localeCompare(b.columnId);
        if (colCmp !== 0) return colCmp;
        const ordCmp = compareOrderKeys(a.orderKey, b.orderKey);
        if (ordCmp !== 0) return ordCmp;
        return a.id.localeCompare(b.id);
      });
    }
    return state;
  }

  private incrementClock(state: BoardState, userId: ID, clientLamport: number, clientVV: Record<ID, number>) {
    state.lamportClock = Math.max(state.lamportClock, clientLamport) + 1;
    state.versionVector[userId] = (state.versionVector[userId] ?? 0) + 1;
    for (const [k, v] of Object.entries(clientVV)) {
      if (k !== userId) {
        state.versionVector[k] = Math.max(state.versionVector[k] ?? 0, v);
      }
    }
  }

  detectAndResolveConflict(incoming: Operation, state: BoardState): ConflictResolution | null {
    const boardOps = this.store.getAllOperations(incoming.boardId);
    const concurrentOps: Operation[] = [];

    for (const existing of boardOps) {
      if (existing.id === incoming.id) continue;
      const relation = compareVersionVectors(incoming.versionVector, existing.versionVector);
      if (relation === 'concurrent' && this.opsConflict(incoming, existing)) {
        concurrentOps.push(existing);
      }
    }

    if (concurrentOps.length === 0) return null;

    const resolution = this.resolveConflict(incoming, concurrentOps, state);

    const winnerOp = concurrentOps.reduce((a, b) =>
      a.lamport > b.lamport ? a : (a.lamport === b.lamport ? (a.userId < b.userId ? a : b) : b)
    );
    resolution.winnerOp = winnerOp;

    try {
      resolution.finalSnapshot = this.extractSnapshotForOp(incoming, winnerOp, state);
    } catch { /* noop */ }

    return resolution;
  }

  private extractSnapshotForOp(
    incoming: Operation,
    winnerOp: Operation,
    state: BoardState
  ): ConflictResolution['finalSnapshot'] {
    const incomingWins = !(
      incoming.lamport < winnerOp.lamport ||
      (incoming.lamport === winnerOp.lamport && incoming.userId < winnerOp.userId)
    );

    const effectiveOp = incomingWins ? incoming : winnerOp;

    switch (effectiveOp.type) {
      case 'MOVE_CARD': {
        const cardId = (effectiveOp as MoveCardOp).payload.cardId;
        const card = state.cards.find(c => c.id === cardId);
        if (card) {
          return { type: 'card', id: cardId, state: deepClone(card) };
        }
        break;
      }
      case 'UPDATE_CARD': {
        const cardId = (effectiveOp as UpdateCardOp).payload.cardId;
        const card = state.cards.find(c => c.id === cardId);
        if (card) return { type: 'card', id: cardId, state: deepClone(card) };
        break;
      }
      case 'DELETE_CARD': {
        const cardId = (effectiveOp as DeleteCardOp).payload.cardId;
        return { type: 'card', id: cardId, state: null as any };
      }
      case 'MOVE_COLUMN':
      case 'UPDATE_COLUMN': {
        const colId = (effectiveOp as MoveColumnOp | UpdateColumnOp).payload.columnId;
        const col = state.columns.find(c => c.id === colId);
        if (col) return { type: 'column', id: colId, state: deepClone(col) };
        break;
      }
      case 'DELETE_COLUMN': {
        const colId = (effectiveOp as DeleteColumnOp).payload.columnId;
        return { type: 'column', id: colId, state: null as any };
      }
      case 'UPDATE_BOARD': {
        return { type: 'board', id: state.board.id, state: deepClone(state.board) };
      }
    }
    return undefined;
  }

  private opsConflict(a: Operation, b: Operation): boolean {
    if (a.boardId !== b.boardId) return false;

    if (a.type === 'MOVE_CARD' && b.type === 'MOVE_CARD') {
      return (a as MoveCardOp).payload.cardId === (b as MoveCardOp).payload.cardId;
    }

    if (a.type === 'DELETE_CARD' && b.type === 'DELETE_CARD') {
      return (a as DeleteCardOp).payload.cardId === (b as DeleteCardOp).payload.cardId;
    }
    if (a.type === 'DELETE_CARD' && (b.type === 'UPDATE_CARD' || b.type === 'MOVE_CARD')) {
      return (a as DeleteCardOp).payload.cardId ===
        (b.type === 'UPDATE_CARD' ? (b as UpdateCardOp).payload.cardId : (b as MoveCardOp).payload.cardId);
    }
    if ((a.type === 'UPDATE_CARD' || a.type === 'MOVE_CARD') && b.type === 'DELETE_CARD') {
      const cardIdA = a.type === 'UPDATE_CARD'
        ? (a as UpdateCardOp).payload.cardId
        : (a as MoveCardOp).payload.cardId;
      return cardIdA === (b as DeleteCardOp).payload.cardId;
    }

    if (a.type === 'UPDATE_CARD' && b.type === 'UPDATE_CARD') {
      const au = (a as UpdateCardOp).payload.newValues;
      const bu = (b as UpdateCardOp).payload.newValues;
      const overlappingFields = Object.keys(au).filter(k => k in bu && k !== 'updatedAt' && k !== 'updatedBy');
      return overlappingFields.length > 0;
    }

    if (a.type === 'DELETE_COLUMN' && b.type === 'DELETE_COLUMN') {
      return (a as DeleteColumnOp).payload.columnId === (b as DeleteColumnOp).payload.columnId;
    }

    if (a.type === 'MOVE_COLUMN' && b.type === 'MOVE_COLUMN') {
      return (a as MoveColumnOp).payload.columnId === (b as MoveColumnOp).payload.columnId;
    }

    if (a.type === 'UPDATE_COLUMN' && b.type === 'UPDATE_COLUMN') {
      const au = (a as UpdateColumnOp).payload.newValues;
      const bu = (b as UpdateColumnOp).payload.newValues;
      return (a as UpdateColumnOp).payload.columnId === (b as UpdateColumnOp).payload.columnId &&
        Object.keys(au).some(k => k in bu && k !== 'updatedAt' && k !== 'updatedBy');
    }

    if (a.type === 'UPDATE_BOARD' && b.type === 'UPDATE_BOARD') {
      const au = (a as UpdateBoardOp).payload.newValues;
      const bu = (b as UpdateBoardOp).payload.newValues;
      return Object.keys(au).some(k => k in bu && k !== 'updatedAt');
    }

    return false;
  }

  private resolveConflict(
    incoming: Operation,
    concurrent: Operation[],
    state: BoardState
  ): ConflictResolution {
    const latest = concurrent.reduce((a, b) =>
      a.lamport > b.lamport ? a : (a.lamport === b.lamport ? (a.userId < b.userId ? a : b) : b)
    );

    switch (incoming.type) {
      case 'MOVE_CARD': {
        if (latest.type === 'MOVE_CARD') {
          return {
            resolved: true,
            discardIncoming: true,
            strategy: 'FIRST_WINS',
            reason: `Card move conflict: first move by user ${latest.userId} to column ${(latest as MoveCardOp).payload.toColumnId} wins; incoming from user ${incoming.userId} rejected`
          };
        }
        if (latest.type === 'DELETE_CARD') {
          return {
            resolved: true,
            discardIncoming: true,
            strategy: 'FIRST_WINS',
            reason: 'Card was already deleted by concurrent operation'
          };
        }
        break;
      }

      case 'UPDATE_CARD': {
        if (latest.type === 'DELETE_CARD') {
          return {
            resolved: true,
            discardIncoming: true,
            strategy: 'FIRST_WINS',
            reason: 'Card was deleted, cannot update'
          };
        }
        if (latest.type === 'UPDATE_CARD') {
          const incomingUpd = incoming as UpdateCardOp;
          const latestUpd = latest as UpdateCardOp;
          const mergedNew: Record<string, any> = { ...latestUpd.payload.newValues };
          let hasChange = false;
          for (const [k, v] of Object.entries(incomingUpd.payload.newValues)) {
            if (!(k in latestUpd.payload.newValues)) {
              mergedNew[k] = v;
              hasChange = true;
            }
          }
          if (hasChange) {
            const modified: UpdateCardOp = {
              ...incomingUpd,
              payload: {
                cardId: incomingUpd.payload.cardId,
                prevValues: incomingUpd.payload.prevValues,
                newValues: mergedNew
              }
            };
            return {
              resolved: true,
              modifiedOperation: modified,
              strategy: 'MERGE',
              reason: 'Merged non-overlapping update fields'
            };
          }
          return {
            resolved: true,
            discardIncoming: true,
            strategy: 'LWW',
            reason: 'All update fields overridden by concurrent update'
          };
        }
        break;
      }

      case 'DELETE_CARD': {
        return {
          resolved: true,
          strategy: 'LWW',
          reason: 'Delete always wins over concurrent modifications'
        };
      }

      case 'UPDATE_COLUMN':
      case 'UPDATE_BOARD': {
        return {
          resolved: true,
          strategy: 'LWW',
          reason: 'LWW for concurrent metadata updates'
        };
      }

      case 'MOVE_COLUMN': {
        if (latest.type === 'MOVE_COLUMN' || latest.type === 'DELETE_COLUMN') {
          return {
            resolved: true,
            discardIncoming: true,
            strategy: 'LWW',
            reason: 'Column operation conflict resolved by LWW'
          };
        }
        break;
      }

      case 'DELETE_COLUMN': {
        return {
          resolved: true,
          strategy: 'LWW',
          reason: 'Column delete wins'
        };
      }
    }

    return {
      resolved: true,
      strategy: 'LWW',
      reason: 'Default LWW resolution'
    };
  }

  applyOperation(op: Operation): OperationResult {
    const state = this.ensureBoardState(op.boardId);
    const clonedState = deepClone(state);

    this.incrementClock(clonedState, op.userId, op.lamport, op.versionVector);

    const conflict = this.detectAndResolveConflict(op, clonedState);

    const preconditionCheck = this.checkPreconditions(op, clonedState);
    if (preconditionCheck) {
      op.status = 'rejected';
      op.rejectionReason = preconditionCheck.error;
      op.conflictResolution = preconditionCheck.conflict;
      this.store.appendRejectedOperation(op);
      return {
        success: false,
        conflict: preconditionCheck.conflict,
        stateAfter: state,
        error: preconditionCheck.error,
        rollbackSnapshots: this.buildRollbackSnapshots(preconditionCheck.conflict, state)
      };
    }

    if (conflict?.discardIncoming) {
      op.status = 'rejected';
      op.rejectionReason = conflict.reason;
      op.conflictResolution = conflict;
      this.store.appendRejectedOperation(op);
      return {
        success: false,
        conflict,
        stateAfter: state,
        error: conflict.reason,
        rollbackSnapshots: this.buildRollbackSnapshots(conflict, state)
      };
    }

    op.lamport = clonedState.lamportClock;
    op.versionVector = { ...clonedState.versionVector };

    const opToApply = conflict?.modifiedOperation ?? op;
    let inverseOp: InverseOperation | undefined;

    try {
      switch (opToApply.type) {
        case 'CREATE_CARD':
          inverseOp = this.applyCreateCard(opToApply as CreateCardOp, clonedState);
          break;
        case 'UPDATE_CARD':
          inverseOp = this.applyUpdateCard(opToApply as UpdateCardOp, clonedState, conflict);
          break;
        case 'DELETE_CARD':
          inverseOp = this.applyDeleteCard(opToApply as DeleteCardOp, clonedState);
          break;
        case 'MOVE_CARD':
          inverseOp = this.applyMoveCard(opToApply as MoveCardOp, clonedState);
          break;
        case 'CREATE_COLUMN':
          inverseOp = this.applyCreateColumn(opToApply as CreateColumnOp, clonedState);
          break;
        case 'UPDATE_COLUMN':
          inverseOp = this.applyUpdateColumn(opToApply as UpdateColumnOp, clonedState);
          break;
        case 'DELETE_COLUMN':
          inverseOp = this.applyDeleteColumn(opToApply as DeleteColumnOp, clonedState);
          break;
        case 'MOVE_COLUMN':
          inverseOp = this.applyMoveColumn(opToApply as MoveColumnOp, clonedState);
          break;
        case 'UPDATE_BOARD':
          inverseOp = this.applyUpdateBoard(opToApply as UpdateBoardOp, clonedState);
          break;
      }
    } catch (e: any) {
      return {
        success: false,
        stateAfter: state,
        error: e.message
      };
    }

    if (conflict) {
      (opToApply as any).conflictResolution = conflict;
    }
    this.store.appendOperation(opToApply);
    this.store.saveBoardState(op.boardId, clonedState);
    this.persistStateToEntities(clonedState);

    return {
      success: true,
      appliedOp: opToApply,
      inverseOp,
      conflict: conflict ?? undefined,
      stateAfter: clonedState
    };
  }

  private computeCardOrderKey(columnId: ID, afterCardId: ID | null | undefined, state: BoardState): string {
    const colCards = state.cards
      .filter(c => c.columnId === columnId)
      .sort((a, b) => compareOrderKeys(a.orderKey, b.orderKey) || a.id.localeCompare(b.id));
    if (colCards.length === 0) return generateKeyBetween(null, null);
    if (!afterCardId) {
      return generateKeyBetween(null, colCards[0].orderKey);
    }
    const afterIdx = colCards.findIndex(c => c.id === afterCardId);
    if (afterIdx === -1) {
      return generateKeyBetween(null, colCards[0].orderKey);
    }
    const afterCard = colCards[afterIdx];
    const nextCard = afterIdx + 1 < colCards.length ? colCards[afterIdx + 1] : null;
    return generateKeyBetween(afterCard.orderKey, nextCard?.orderKey ?? null);
  }

  private computeColumnOrderKey(afterColumnId: ID | null | undefined, state: BoardState): string {
    const cols = state.columns.sort((a, b) => compareOrderKeys(a.orderKey, b.orderKey) || a.id.localeCompare(b.id));
    if (cols.length === 0) return generateKeyBetween(null, null);
    if (!afterColumnId) {
      return generateKeyBetween(null, cols[0].orderKey);
    }
    const afterIdx = cols.findIndex(c => c.id === afterColumnId);
    if (afterIdx === -1) {
      return generateKeyBetween(null, cols[0].orderKey);
    }
    const afterCol = cols[afterIdx];
    const nextCol = afterIdx + 1 < cols.length ? cols[afterIdx + 1] : null;
    return generateKeyBetween(afterCol.orderKey, nextCol?.orderKey ?? null);
  }

  private checkPreconditions(op: Operation, state: BoardState): { error: string; conflict: ConflictResolution } | null {
    if (op.type === 'MOVE_CARD') {
      const moveOp = op as MoveCardOp;
      const card = state.cards.find(c => c.id === moveOp.payload.cardId);
      if (!card) return null;
      if (card.columnId !== moveOp.payload.fromColumnId) {
        return {
          error: `Card ${moveOp.payload.cardId} is no longer in column ${moveOp.payload.fromColumnId}; moved to ${card.columnId} by another user`,
          conflict: {
            resolved: true,
            discardIncoming: true,
            strategy: 'FIRST_WINS',
            reason: `Card was already moved to column ${card.columnId} by another user`,
            winnerOp: undefined,
            finalSnapshot: { type: 'card', id: card.id, state: deepClone(card) }
          }
        };
      }
    }
    if (op.type === 'UPDATE_CARD') {
      const updOp = op as UpdateCardOp;
      const card = state.cards.find(c => c.id === updOp.payload.cardId);
      if (!card) {
        return {
          error: `Card ${updOp.payload.cardId} not found (may have been deleted)`,
          conflict: {
            resolved: true, discardIncoming: true, strategy: 'FIRST_WINS',
            reason: 'Card was deleted by another user',
            finalSnapshot: { type: 'card', id: updOp.payload.cardId, state: null as any }
          }
        };
      }
    }
    return null;
  }

  private buildRollbackSnapshots(conflict: ConflictResolution | undefined, state: BoardState): OperationResult['rollbackSnapshots'] {
    const snapshots: OperationResult['rollbackSnapshots'] = [];
    if (!conflict) return snapshots;
    if (conflict.finalSnapshot && conflict.finalSnapshot.state) {
      snapshots.push(conflict.finalSnapshot as any);
    }
    if (conflict.finalSnapshot && conflict.finalSnapshot.type === 'card') {
      const cardId = conflict.finalSnapshot.id;
      const affectedCards = state.cards.filter(c => c.id === cardId);
      const affectedCols = new Set(affectedCards.map(c => c.columnId));
      for (const colId of affectedCols) {
        snapshots.push({
          type: 'column',
          id: colId,
          state: state.cards
            .filter(c => c.columnId === colId)
            .sort((a, b) => compareOrderKeys(a.orderKey, b.orderKey) || a.id.localeCompare(b.id))
            .map(c => ({ id: c.id, orderKey: c.orderKey, columnId: c.columnId, title: c.title }))
        });
      }
    }
    return snapshots;
  }

  private persistStateToEntities(state: BoardState) {
    this.store.saveBoard(state.board);
    for (const col of state.columns) {
      this.store.saveColumn(col);
    }
    for (const card of state.cards) {
      this.store.saveCard(card);
    }
  }

  private applyCreateCard(op: CreateCardOp, state: BoardState): InverseOperation {
    const { cardId, columnId, title, description, labels, dueDate, assignees, afterCardId } = op.payload;
    const orderKey = this.computeCardOrderKey(columnId, afterCardId, state);
    const card: Card = {
      id: cardId,
      title,
      description,
      columnId,
      orderKey,
      createdAt: op.timestamp,
      createdBy: op.userId,
      updatedAt: op.timestamp,
      updatedBy: op.userId,
      labels,
      dueDate,
      assignees
    };
    state.cards.push(card);
    this.sortCardsInColumn(state, columnId);

    (op.payload as any).orderKey = orderKey;
    (op.payload as any).afterCardId = afterCardId ?? null;

    return {
      id: uuidv4(),
      type: 'DELETE_CARD',
      boardId: op.boardId,
      userId: op.userId,
      timestamp: Date.now(),
      lamport: state.lamportClock,
      versionVector: { ...state.versionVector },
      payload: { cardId, cardSnapshot: deepClone(card) }
    };
  }

  private applyUpdateCard(op: UpdateCardOp, state: BoardState, conflict?: ConflictResolution | null): InverseOperation {
    const idx = state.cards.findIndex(c => c.id === op.payload.cardId);
    if (idx === -1) throw new Error(`Card ${op.payload.cardId} not found`);

    const prevSnapshot = deepClone(state.cards[idx]);
    const effectiveNew = conflict?.modifiedOperation
      ? (conflict.modifiedOperation as UpdateCardOp).payload.newValues
      : op.payload.newValues;

    state.cards[idx] = {
      ...state.cards[idx],
      ...effectiveNew,
      updatedAt: op.timestamp,
      updatedBy: op.userId
    };

    const appliedPrev: Partial<Card> = {};
    for (const k of Object.keys(effectiveNew)) {
      (appliedPrev as any)[k] = (prevSnapshot as any)[k];
    }

    return {
      id: uuidv4(),
      type: 'UPDATE_CARD',
      boardId: op.boardId,
      userId: op.userId,
      timestamp: Date.now(),
      lamport: state.lamportClock,
      versionVector: { ...state.versionVector },
      payload: {
        cardId: op.payload.cardId,
        prevValues: effectiveNew,
        newValues: appliedPrev
      }
    };
  }

  private applyDeleteCard(op: DeleteCardOp, state: BoardState): InverseOperation {
    const idx = state.cards.findIndex(c => c.id === op.payload.cardId);
    if (idx === -1) throw new Error(`Card ${op.payload.cardId} not found`);
    const snapshot = deepClone(state.cards[idx]);
    const columnId = snapshot.columnId;
    const beforeCard = idx > 0 && state.cards[idx - 1].columnId === columnId
      ? state.cards[idx - 1] : null;
    state.cards.splice(idx, 1);

    return {
      id: uuidv4(),
      type: 'CREATE_CARD',
      boardId: op.boardId,
      userId: op.userId,
      timestamp: Date.now(),
      lamport: state.lamportClock,
      versionVector: { ...state.versionVector },
      payload: {
        cardId: snapshot.id,
        columnId: snapshot.columnId,
        title: snapshot.title,
        description: snapshot.description,
        orderKey: snapshot.orderKey,
        afterCardId: beforeCard?.id ?? null,
        labels: snapshot.labels,
        dueDate: snapshot.dueDate,
        assignees: snapshot.assignees
      }
    };
  }

  private applyMoveCard(op: MoveCardOp, state: BoardState): InverseOperation {
    const idx = state.cards.findIndex(c => c.id === op.payload.cardId);
    if (idx === -1) throw new Error(`Card ${op.payload.cardId} not found`);

    const card = state.cards[idx];
    const prevColumnId = card.columnId;
    const prevOrderKey = card.orderKey;

    const newOrderKey = this.computeCardOrderKey(op.payload.toColumnId, op.payload.afterCardId, state);

    card.columnId = op.payload.toColumnId;
    card.orderKey = newOrderKey;
    card.updatedAt = op.timestamp;
    card.updatedBy = op.userId;

    (op.payload as any).prevOrderKey = prevOrderKey;
    (op.payload as any).newOrderKey = newOrderKey;
    (op.payload as any).afterCardId = op.payload.afterCardId ?? null;

    this.sortCardsInColumn(state, prevColumnId);
    if (prevColumnId !== op.payload.toColumnId) {
      this.sortCardsInColumn(state, op.payload.toColumnId);
    }

    return {
      id: uuidv4(),
      type: 'MOVE_CARD',
      boardId: op.boardId,
      userId: op.userId,
      timestamp: Date.now(),
      lamport: state.lamportClock,
      versionVector: { ...state.versionVector },
      payload: {
        cardId: op.payload.cardId,
        fromColumnId: op.payload.toColumnId,
        toColumnId: prevColumnId,
        prevOrderKey: newOrderKey,
        newOrderKey: prevOrderKey,
        afterCardId: prevOrderKey
          ? (state.cards.find(c => c.id === op.payload.cardId)?.orderKey ?? null)
          : null
      }
    };
  }

  private applyCreateColumn(op: CreateColumnOp, state: BoardState): InverseOperation {
    const { columnId, title, restoreCards, afterColumnId } = op.payload;
    const orderKey = this.computeColumnOrderKey(afterColumnId, state);
    const column: Column = {
      id: columnId,
      title,
      boardId: op.boardId,
      orderKey,
      createdAt: op.timestamp,
      createdBy: op.userId,
      updatedAt: op.timestamp,
      updatedBy: op.userId
    };
    state.columns.push(column);
    state.columns.sort((a, b) => compareOrderKeys(a.orderKey, b.orderKey) || a.id.localeCompare(b.id));
    state.board.updatedAt = op.timestamp;

    (op.payload as any).orderKey = orderKey;
    (op.payload as any).afterColumnId = afterColumnId ?? null;

    const restoredCardSnapshots: Card[] = [];
    if (restoreCards && restoreCards.length > 0) {
      for (const cardSnap of restoreCards) {
        if (state.cards.some(c => c.id === cardSnap.id)) continue;
        const restored: Card = {
          ...deepClone(cardSnap),
          columnId,
          updatedAt: op.timestamp,
          updatedBy: op.userId
        };
        state.cards.push(restored);
        restoredCardSnapshots.push(deepClone(restored));
      }
    }

    return {
      id: uuidv4(),
      type: 'DELETE_COLUMN',
      boardId: op.boardId,
      userId: op.userId,
      timestamp: Date.now(),
      lamport: state.lamportClock,
      versionVector: { ...state.versionVector },
      payload: {
        columnId,
        columnSnapshot: deepClone(column),
        affectedCards: restoredCardSnapshots.length > 0
          ? restoredCardSnapshots
          : state.cards.filter(c => c.columnId === columnId).map(deepClone)
      }
    };
  }

  private applyUpdateColumn(op: UpdateColumnOp, state: BoardState): InverseOperation {
    const idx = state.columns.findIndex(c => c.id === op.payload.columnId);
    if (idx === -1) throw new Error(`Column ${op.payload.columnId} not found`);
    const prev = deepClone(state.columns[idx]);
    state.columns[idx] = {
      ...state.columns[idx],
      ...op.payload.newValues,
      updatedAt: op.timestamp,
      updatedBy: op.userId
    };
    state.board.updatedAt = op.timestamp;

    return {
      id: uuidv4(),
      type: 'UPDATE_COLUMN',
      boardId: op.boardId,
      userId: op.userId,
      timestamp: Date.now(),
      lamport: state.lamportClock,
      versionVector: { ...state.versionVector },
      payload: {
        columnId: op.payload.columnId,
        prevValues: op.payload.newValues,
        newValues: (() => {
          const r: Partial<Column> = {};
          for (const k of Object.keys(op.payload.newValues)) {
            (r as any)[k] = (prev as any)[k];
          }
          return r;
        })()
      }
    };
  }

  private applyDeleteColumn(op: DeleteColumnOp, state: BoardState): InverseOperation {
    const idx = state.columns.findIndex(c => c.id === op.payload.columnId);
    if (idx === -1) throw new Error(`Column ${op.payload.columnId} not found`);

    const colSnapshot = deepClone(state.columns[idx]);
    const cardsInCol = state.cards.filter(c => c.columnId === op.payload.columnId).map(deepClone);

    state.columns.splice(idx, 1);
    state.cards = state.cards.filter(c => c.columnId !== op.payload.columnId);
    state.board.updatedAt = op.timestamp;

    return {
      id: uuidv4(),
      type: 'CREATE_COLUMN',
      boardId: op.boardId,
      userId: op.userId,
      timestamp: Date.now(),
      lamport: state.lamportClock,
      versionVector: { ...state.versionVector },
      payload: {
        columnId: colSnapshot.id,
        title: colSnapshot.title,
        orderKey: colSnapshot.orderKey,
        restoreCards: cardsInCol
      }
    };
  }

  private applyMoveColumn(op: MoveColumnOp, state: BoardState): InverseOperation {
    const idx = state.columns.findIndex(c => c.id === op.payload.columnId);
    if (idx === -1) throw new Error(`Column ${op.payload.columnId} not found`);

    const prevOrderKey = state.columns[idx].orderKey;
    const newOrderKey = this.computeColumnOrderKey(op.payload.afterColumnId, state);
    state.columns[idx].orderKey = newOrderKey;
    state.columns[idx].updatedAt = op.timestamp;
    state.columns[idx].updatedBy = op.userId;
    state.columns.sort((a, b) => compareOrderKeys(a.orderKey, b.orderKey) || a.id.localeCompare(b.id));
    state.board.updatedAt = op.timestamp;

    (op.payload as any).prevOrderKey = prevOrderKey;
    (op.payload as any).newOrderKey = newOrderKey;
    (op.payload as any).afterColumnId = op.payload.afterColumnId ?? null;

    return {
      id: uuidv4(),
      type: 'MOVE_COLUMN',
      boardId: op.boardId,
      userId: op.userId,
      timestamp: Date.now(),
      lamport: state.lamportClock,
      versionVector: { ...state.versionVector },
      payload: {
        columnId: op.payload.columnId,
        prevOrderKey: newOrderKey,
        newOrderKey: prevOrderKey
      }
    };
  }

  private applyUpdateBoard(op: UpdateBoardOp, state: BoardState): InverseOperation {
    const prev = deepClone(state.board);
    state.board = {
      ...state.board,
      ...op.payload.newValues,
      updatedAt: op.timestamp
    };

    return {
      id: uuidv4(),
      type: 'UPDATE_BOARD',
      boardId: op.boardId,
      userId: op.userId,
      timestamp: Date.now(),
      lamport: state.lamportClock,
      versionVector: { ...state.versionVector },
      payload: {
        prevValues: op.payload.newValues,
        newValues: (() => {
          const r: Partial<Board> = {};
          for (const k of Object.keys(op.payload.newValues)) {
            (r as any)[k] = (prev as any)[k];
          }
          return r;
        })()
      }
    };
  }

  private sortCardsInColumn(state: BoardState, columnId: ID) {
    state.cards.sort((a, b) => {
      if (a.columnId !== b.columnId) return a.columnId.localeCompare(b.columnId);
      const cmp = compareOrderKeys(a.orderKey, b.orderKey);
      if (cmp !== 0) return cmp;
      return a.id.localeCompare(b.id);
    });
  }
}
