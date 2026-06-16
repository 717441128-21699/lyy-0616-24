import {
  Board, Card, Column, Operation, BoardState, ID, User, BoardMember, UserUndoStack, PresenceInfo, AuditQuery, OperationType, OperationStatus
} from './types';
import { compareOrderKeys } from './fractional-indexing';

export interface IStore {
  getBoard(boardId: ID): Board | undefined;
  saveBoard(board: Board): void;
  deleteBoard(boardId: ID): void;
  listBoardsByUser(userId: ID): Board[];

  getColumns(boardId: ID): Column[];
  getColumn(columnId: ID): Column | undefined;
  saveColumn(column: Column): void;
  deleteColumn(columnId: ID): void;

  getCards(boardId: ID): Card[];
  getCard(cardId: ID): Card | undefined;
  saveCard(card: Card): void;
  deleteCard(cardId: ID): void;
  getCardsByColumn(columnId: ID): Card[];

  getBoardState(boardId: ID): BoardState | undefined;
  saveBoardState(boardId: ID, state: BoardState): void;

  appendOperation(op: Operation): void;
  appendRejectedOperation(op: Operation): void;
  getOperationsAfter(boardId: ID, versionVector: Record<ID, number>): Operation[];
  getAllOperations(boardId: ID): Operation[];
  getOperationById(opId: ID): Operation | undefined;
  updateOperation(opId: ID, updates: Partial<Operation>): void;

  queryAudit(query: AuditQuery): { items: Operation[]; total: number };
  getAuditDetail(boardId: ID, opId: ID): {
    operation: Operation | undefined;
    originalOp?: Operation;
    undoOp?: Operation;
    redoOp?: Operation;
    loserOp?: Operation;
  };

  getUser(userId: ID): User | undefined;
  saveUser(user: User): void;
  getUserOrCreate(userId: ID, fallbackName: string): User;

  getUndoStack(userId: ID, boardId: ID): UserUndoStack;
  pushUndo(userId: ID, boardId: ID, inverseOp: Operation): void;
  popUndo(userId: ID, boardId: ID): Operation | undefined;
  pushRedo(userId: ID, boardId: ID, op: Operation): void;
  popRedo(userId: ID, boardId: ID): Operation | undefined;
  clearRedo(userId: ID, boardId: ID): void;

  addPresence(boardId: ID, info: PresenceInfo): void;
  removePresence(boardId: ID, socketId: string): void;
  getPresences(boardId: ID): PresenceInfo[];
  updatePresenceFocus(boardId: ID, socketId: string, focusedOn: PresenceInfo['focusedOn']): void;

  addMember(boardId: ID, member: BoardMember): void;
  removeMember(boardId: ID, userId: ID): void;
  getMember(boardId: ID, userId: ID): BoardMember | undefined;
  updateMemberRole(boardId: ID, userId: ID, role: BoardMember['role']): void;

  hasClientOp(boardId: ID, clientOpId: string): boolean;
}

export class InMemoryStore implements IStore {
  private boards: Map<ID, Board> = new Map();
  private columns: Map<ID, Column> = new Map();
  private cards: Map<ID, Card> = new Map();
  private boardStates: Map<ID, BoardState> = new Map();
  private operations: Map<ID, Operation[]> = new Map();
  private operationIndex: Map<ID, Operation> = new Map();
  private users: Map<ID, User> = new Map();
  private undoStacks: Map<string, UserUndoStack> = new Map();
  private redoStacks: Map<string, Operation[]> = new Map();
  private presences: Map<ID, Map<string, PresenceInfo>> = new Map();
  private clientOpIds: Map<ID, Set<string>> = new Map();

  private undoKey(userId: ID, boardId: ID): string {
    return `${userId}:${boardId}`;
  }

  getBoard(boardId: ID): Board | undefined {
    return this.boards.get(boardId);
  }

  saveBoard(board: Board): void {
    this.boards.set(board.id, board);
  }

  deleteBoard(boardId: ID): void {
    this.boards.delete(boardId);
    this.boardStates.delete(boardId);
    this.operations.delete(boardId);
    this.clientOpIds.delete(boardId);
    for (const col of this.getColumns(boardId)) {
      this.deleteColumn(col.id);
    }
  }

  listBoardsByUser(userId: ID): Board[] {
    const result: Board[] = [];
    for (const board of this.boards.values()) {
      if (board.members.some(m => m.userId === userId)) {
        result.push(board);
      }
    }
    return result;
  }

  getColumns(boardId: ID): Column[] {
    const cols: Column[] = [];
    for (const col of this.columns.values()) {
      if (col.boardId === boardId) cols.push(col);
    }
    return cols;
  }

  getColumn(columnId: ID): Column | undefined {
    return this.columns.get(columnId);
  }

  saveColumn(column: Column): void {
    this.columns.set(column.id, column);
  }

  deleteColumn(columnId: ID): void {
    this.columns.delete(columnId);
    for (const card of this.getCardsByColumn(columnId)) {
      this.deleteCard(card.id);
    }
  }

  getCards(boardId: ID): Card[] {
    const result: Card[] = [];
    const colIds = new Set(this.getColumns(boardId).map(c => c.id));
    for (const card of this.cards.values()) {
      if (colIds.has(card.columnId)) result.push(card);
    }
    return result;
  }

  getCard(cardId: ID): Card | undefined {
    return this.cards.get(cardId);
  }

  saveCard(card: Card): void {
    this.cards.set(card.id, card);
  }

  deleteCard(cardId: ID): void {
    this.cards.delete(cardId);
  }

  getCardsByColumn(columnId: ID): Card[] {
    const result: Card[] = [];
    for (const card of this.cards.values()) {
      if (card.columnId === columnId) result.push(card);
    }
    return result;
  }

  getBoardState(boardId: ID): BoardState | undefined {
    const state = this.boardStates.get(boardId);
    if (!state) return undefined;
    state.columns.sort((a, b) =>
      compareOrderKeys(a.orderKey, b.orderKey) || a.id.localeCompare(b.id)
    );
    state.cards.sort((a, b) => {
      const colCmp = a.columnId.localeCompare(b.columnId);
      if (colCmp !== 0) return colCmp;
      const ordCmp = compareOrderKeys(a.orderKey, b.orderKey);
      if (ordCmp !== 0) return ordCmp;
      return a.id.localeCompare(b.id);
    });
    return state;
  }

  saveBoardState(boardId: ID, state: BoardState): void {
    this.boardStates.set(boardId, state);
  }

  appendOperation(op: Operation): void {
    if (!this.operations.has(op.boardId)) {
      this.operations.set(op.boardId, []);
    }
    if (op.clientOpId) {
      if (!this.clientOpIds.has(op.boardId)) {
        this.clientOpIds.set(op.boardId, new Set());
      }
      this.clientOpIds.get(op.boardId)!.add(op.clientOpId);
    }
    op.status = 'applied';
    this.operations.get(op.boardId)!.push(op);
    this.operationIndex.set(op.id, op);
  }

  appendRejectedOperation(op: Operation): void {
    op.status = 'rejected';
    if (!this.operations.has(op.boardId)) {
      this.operations.set(op.boardId, []);
    }
    this.operations.get(op.boardId)!.push(op);
    this.operationIndex.set(op.id, op);
  }

  updateOperation(opId: ID, updates: Partial<Operation>): void {
    const op = this.operationIndex.get(opId);
    if (op) {
      Object.assign(op, updates);
    }
  }

  queryAudit(query: AuditQuery): { items: Operation[]; total: number } {
    const ops = this.operations.get(query.boardId) ?? [];
    let filtered = ops.filter(op => {
      if (query.userId && op.userId !== query.userId) return false;
      if (query.opType && op.type !== query.opType) return false;
      if (query.since !== undefined && op.timestamp < query.since) return false;
      if (query.until !== undefined && op.timestamp > query.until) return false;
      if (!query.includeRejected && op.status === 'rejected') return false;
      return true;
    });

    filtered.sort((a, b) => b.timestamp - a.timestamp || b.lamport - a.lamport);

    const total = filtered.length;

    const offset = query.offset ?? 0;
    const limit = query.limit ?? 100;
    const items = filtered.slice(offset, offset + limit);

    return { items, total };
  }

  getAuditDetail(boardId: ID, opId: ID): {
    operation: Operation | undefined;
    originalOp?: Operation;
    undoOp?: Operation;
    redoOp?: Operation;
    loserOp?: Operation;
  } {
    const operation = this.operationIndex.get(opId);
    if (!operation || operation.boardId !== boardId) return { operation: undefined };

    const result: any = { operation };

    if (operation.compensatesOpId) {
      result.originalOp = this.operationIndex.get(operation.compensatesOpId);
    }
    if (operation.undoneByOpId) {
      result.undoOp = this.operationIndex.get(operation.undoneByOpId);
    }
    if (operation.redoneByOpId) {
      result.redoOp = this.operationIndex.get(operation.redoneByOpId);
    }
    if (operation.conflictResolution?.winnerOp?.id && operation.conflictResolution.winnerOp.id !== opId) {
      result.loserOp = operation;
    }
    if (operation.status === 'applied' && operation.conflictResolution?.winnerOp?.id === opId) {
      const ops = this.operations.get(boardId) ?? [];
      const loser = ops.find(o =>
        o.status === 'rejected' &&
        o.conflictResolution?.winnerOp?.id === opId &&
        o.id !== opId
      );
      if (loser) result.loserOp = loser;
    }

    return result;
  }

  hasClientOp(boardId: ID, clientOpId: string): boolean {
    return this.clientOpIds.get(boardId)?.has(clientOpId) ?? false;
  }

  getOperationsAfter(boardId: ID, versionVector: Record<ID, number>): Operation[] {
    const ops = this.operations.get(boardId) ?? [];
    return ops.filter(op => {
      const userOpNum = op.versionVector[op.userId] ?? 0;
      const lastSeenForUser = versionVector[op.userId] ?? 0;
      return userOpNum > lastSeenForUser;
    });
  }

  getAllOperations(boardId: ID): Operation[] {
    return this.operations.get(boardId) ?? [];
  }

  getOperationById(opId: ID): Operation | undefined {
    return this.operationIndex.get(opId);
  }

  getUser(userId: ID): User | undefined {
    return this.users.get(userId);
  }

  saveUser(user: User): void {
    this.users.set(user.id, user);
  }

  getUserOrCreate(userId: ID, fallbackName: string): User {
    let user = this.users.get(userId);
    if (!user) {
      user = { id: userId, name: fallbackName };
      this.users.set(userId, user);
    }
    return user;
  }

  getUndoStack(userId: ID, boardId: ID): UserUndoStack {
    const key = this.undoKey(userId, boardId);
    if (!this.undoStacks.has(key)) {
      this.undoStacks.set(key, { userId, undoStack: [], redoStack: [] });
    }
    return this.undoStacks.get(key)!;
  }

  pushUndo(userId: ID, boardId: ID, inverseOp: Operation): void {
    const stack = this.getUndoStack(userId, boardId);
    stack.undoStack.push(inverseOp);
    if (stack.undoStack.length > 100) {
      stack.undoStack.shift();
    }
  }

  popUndo(userId: ID, boardId: ID): Operation | undefined {
    const stack = this.getUndoStack(userId, boardId);
    return stack.undoStack.pop();
  }

  pushRedo(userId: ID, boardId: ID, op: Operation): void {
    const key = this.undoKey(userId, boardId);
    if (!this.redoStacks.has(key)) {
      this.redoStacks.set(key, []);
    }
    this.redoStacks.get(key)!.push(op);
  }

  popRedo(userId: ID, boardId: ID): Operation | undefined {
    const key = this.undoKey(userId, boardId);
    return this.redoStacks.get(key)?.pop();
  }

  clearRedo(userId: ID, boardId: ID): void {
    const key = this.undoKey(userId, boardId);
    this.redoStacks.delete(key);
  }

  addPresence(boardId: ID, info: PresenceInfo): void {
    if (!this.presences.has(boardId)) {
      this.presences.set(boardId, new Map());
    }
    this.presences.get(boardId)!.set(info.socketId, info);
  }

  removePresence(boardId: ID, socketId: string): void {
    this.presences.get(boardId)?.delete(socketId);
  }

  getPresences(boardId: ID): PresenceInfo[] {
    return Array.from(this.presences.get(boardId)?.values() ?? []);
  }

  updatePresenceFocus(boardId: ID, socketId: string, focusedOn: PresenceInfo['focusedOn']): void {
    const info = this.presences.get(boardId)?.get(socketId);
    if (info) {
      info.focusedOn = focusedOn;
    }
  }

  addMember(boardId: ID, member: BoardMember): void {
    const board = this.getBoard(boardId);
    if (board) {
      const existing = board.members.findIndex(m => m.userId === member.userId);
      if (existing >= 0) {
        board.members[existing] = member;
      } else {
        board.members.push(member);
      }
      this.saveBoard(board);
    }
  }

  removeMember(boardId: ID, userId: ID): void {
    const board = this.getBoard(boardId);
    if (board) {
      board.members = board.members.filter(m => m.userId !== userId);
      this.saveBoard(board);
    }
  }

  getMember(boardId: ID, userId: ID): BoardMember | undefined {
    return this.getBoard(boardId)?.members.find(m => m.userId === userId);
  }

  updateMemberRole(boardId: ID, userId: ID, role: BoardMember['role']): void {
    const board = this.getBoard(boardId);
    if (board) {
      const member = board.members.find(m => m.userId === userId);
      if (member) {
        member.role = role;
        this.saveBoard(board);
      }
    }
  }
}
