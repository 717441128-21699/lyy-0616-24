import { Operation, ID, InverseOperation, OperationResult } from './types';
import { IStore } from './store';
import { OperationEngine } from './operation-engine';
import { PermissionService } from './permissions';

export interface UndoResult {
  success: boolean;
  appliedOp?: Operation;
  inverseForUndo?: InverseOperation;
  error?: string;
}

export class UndoManager {
  private store: IStore;
  private engine: OperationEngine;
  private permissions: PermissionService;

  constructor(store: IStore, engine: OperationEngine, permissions: PermissionService) {
    this.store = store;
    this.engine = engine;
    this.permissions = permissions;
  }

  recordInverseOp(userId: ID, boardId: ID, inverseOp: InverseOperation) {
    this.store.pushUndo(userId, boardId, inverseOp);
    this.store.clearRedo(userId, boardId);
  }

  canUndo(userId: ID, boardId: ID): boolean {
    const stack = this.store.getUndoStack(userId, boardId);
    return stack.undoStack.length > 0;
  }

  canRedo(userId: ID, boardId: ID): boolean {
    const key = `${userId}:${boardId}`;
    const redo = (this.store as any).redoStacks?.get?.(key);
    return redo && redo.length > 0;
  }

  undo(userId: ID, boardId: ID): UndoResult {
    const inverseOp = this.store.popUndo(userId, boardId);
    if (!inverseOp) {
      return { success: false, error: 'Nothing to undo' };
    }

    inverseOp.userId = userId;
    inverseOp.timestamp = Date.now();

    try {
      this.permissions.checkCanApplyOperation(userId, inverseOp);
    } catch (e: any) {
      this.store.pushUndo(userId, boardId, inverseOp);
      return { success: false, error: e.message };
    }

    const result = this.engine.applyOperation(inverseOp);

    if (!result.success) {
      this.store.pushUndo(userId, boardId, inverseOp);
      return { success: false, error: result.error };
    }

    if (result.inverseOp && result.appliedOp) {
      this.store.pushRedo(userId, boardId, result.inverseOp);
    }

    return {
      success: true,
      appliedOp: result.appliedOp,
      inverseForUndo: result.inverseOp
    };
  }

  redo(userId: ID, boardId: ID): UndoResult {
    const redoOp = this.store.popRedo(userId, boardId);
    if (!redoOp) {
      return { success: false, error: 'Nothing to redo' };
    }

    redoOp.userId = userId;
    redoOp.timestamp = Date.now();

    try {
      this.permissions.checkCanApplyOperation(userId, redoOp);
    } catch (e: any) {
      this.store.pushRedo(userId, boardId, redoOp);
      return { success: false, error: e.message };
    }

    const result = this.engine.applyOperation(redoOp);

    if (!result.success) {
      this.store.pushRedo(userId, boardId, redoOp);
      return { success: false, error: result.error };
    }

    if (result.inverseOp) {
      this.store.pushUndo(userId, boardId, result.inverseOp);
    }

    return {
      success: true,
      appliedOp: result.appliedOp,
      inverseForUndo: result.inverseOp
    };
  }
}
