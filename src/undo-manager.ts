import { Operation, ID, InverseOperation, OperationResult } from './types';
import { IStore } from './store';
import { OperationEngine } from './operation-engine';
import { PermissionService } from './permissions';
import { v4 as uuidv4 } from 'uuid';

export interface UndoResult {
  success: boolean;
  appliedOp?: Operation;
  inverseForUndo?: InverseOperation;
  /** undo 元操作（审计记录用） */
  undoOp?: Operation;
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

  recordInverseOp(userId: ID, boardId: ID, inverseOp: InverseOperation, originalOp: Operation) {
    (inverseOp as any)._originalOpId = originalOp.id;
    (inverseOp as any)._originalOpType = originalOp.type;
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

    const originalOpId = (inverseOp as any)._originalOpId;
    const originalOpType = (inverseOp as any)._originalOpType;

    inverseOp.userId = userId;
    inverseOp.timestamp = Date.now();
    inverseOp.id = uuidv4();
    (inverseOp as any).compensatesOpId = originalOpId;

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
      (result.inverseOp as any)._originalOpId = originalOpId;
      (result.inverseOp as any)._originalOpType = originalOpType;
      this.store.pushRedo(userId, boardId, result.inverseOp);
    }

    if (result.appliedOp && originalOpId) {
      this.store.updateOperation(originalOpId, { undoneByOpId: result.appliedOp.id });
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

    const originalOpId = (redoOp as any)._originalOpId;
    const originalOpType = (redoOp as any)._originalOpType;

    redoOp.userId = userId;
    redoOp.timestamp = Date.now();
    redoOp.id = uuidv4();
    (redoOp as any).compensatesOpId = originalOpId;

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
      (result.inverseOp as any)._originalOpId = originalOpId;
      (result.inverseOp as any)._originalOpType = originalOpType;
      this.store.pushUndo(userId, boardId, result.inverseOp);
    }

    if (result.appliedOp && originalOpId) {
      this.store.updateOperation(originalOpId, { redoneByOpId: result.appliedOp.id });
    }

    return {
      success: true,
      appliedOp: result.appliedOp,
      inverseForUndo: result.inverseOp
    };
  }
}
