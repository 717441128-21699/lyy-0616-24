import { Request, Response, Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { IStore } from '../store';
import { PermissionService, PermissionDeniedError } from '../permissions';
import {
  Board, Column, Card, ID, UserRole, BoardMember,
  Operation, CreateCardOp, UpdateCardOp, DeleteCardOp, MoveCardOp,
  CreateColumnOp, UpdateColumnOp, DeleteColumnOp, MoveColumnOp, UpdateBoardOp
} from '../types';
import { OperationEngine } from '../operation-engine';
import { UndoManager } from '../undo-manager';
import { generateKeyBetween, generateNKeysBetween } from '../fractional-indexing';
import { emitOperationApplied } from '../op-bus';

export interface KanbanRouterOptions {
  store: IStore;
  permissions: PermissionService;
  engine: OperationEngine;
  undoManager: UndoManager;
  broadcastOp: (boardId: ID, op: Operation, sourceSocketId?: string) => void;
}

export function createKanbanRouter(options: KanbanRouterOptions) {
  const { store, permissions, engine, undoManager, broadcastOp } = options;
  const router = Router();

  function handlePermissionError(res: Response, e: any) {
    if (e instanceof PermissionDeniedError) {
      res.status(403).json({ error: e.message });
      return true;
    }
    return false;
  }

  function requireAuth(req: Request, res: Response): { userId: ID; user: any } | null {
    if (!req.auth) {
      res.status(401).json({ error: 'Unauthenticated' });
      return null;
    }
    return { userId: req.auth.userId, user: req.auth.user };
  }

  router.get('/boards', (req: Request, res: Response) => {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const boards = store.listBoardsByUser(auth.userId);
    res.json({ boards });
  });

  router.post('/boards', (req: Request, res: Response) => {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const { title, description } = req.body || {};
    if (!title) {
      res.status(400).json({ error: 'title is required' });
      return;
    }
    const now = Date.now();
    const board: Board = {
      id: uuidv4(),
      title,
      description,
      members: [{ userId: auth.userId, role: 'owner', joinedAt: now }],
      createdAt: now,
      createdBy: auth.userId,
      updatedAt: now
    };
    store.saveBoard(board);
    const initVV: Record<ID, number> = {};
    initVV[auth.userId] = 0;
    store.saveBoardState(board.id, {
      board,
      columns: [],
      cards: [],
      lamportClock: 0,
      versionVector: initVV
    });

    const defaultCols = ['待办', '进行中', '已完成'];
    const orderKeys = generateNKeysBetween(null, null, defaultCols.length);
    defaultCols.forEach((colTitle, i) => {
      const createColOp: CreateColumnOp = {
        id: uuidv4(),
        type: 'CREATE_COLUMN',
        boardId: board.id,
        userId: auth.userId,
        timestamp: now + i + 1,
        lamport: i + 1,
        versionVector: { ...initVV, [auth.userId]: i + 1 },
        payload: { columnId: uuidv4(), title: colTitle, orderKey: orderKeys[i] }
      };
      engine.applyOperation(createColOp);
    });

    res.status(201).json({ board: store.getBoard(board.id) });
  });

  router.get('/boards/:boardId', (req: Request, res: Response) => {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const { boardId } = req.params;
    try {
      permissions.checkPermission(boardId, auth.userId, 'board:read');
    } catch (e) {
      if (!handlePermissionError(res, e)) res.status(404).json({ error: 'Board not found' });
      return;
    }
    const state = store.getBoardState(boardId);
    if (!state) {
      res.status(404).json({ error: 'Board not found' });
      return;
    }
    res.json({
      state,
      operations: store.getAllOperations(boardId),
      canUndo: undoManager.canUndo(auth.userId, boardId),
      canRedo: undoManager.canRedo(auth.userId, boardId),
      members: state.board.members,
      presences: store.getPresences(boardId)
    });
  });

  router.put('/boards/:boardId', (req: Request, res: Response) => {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const { boardId } = req.params;
    const { title, description } = req.body || {};
    const board = store.getBoard(boardId);
    if (!board) {
      res.status(404).json({ error: 'Board not found' });
      return;
    }
    const newValues: Partial<Board> = {};
    const prevValues: Partial<Board> = {};
    if (title !== undefined && title !== board.title) {
      newValues.title = title;
      prevValues.title = board.title;
    }
    if (description !== undefined && description !== board.description) {
      newValues.description = description;
      prevValues.description = board.description;
    }
    if (Object.keys(newValues).length === 0) {
      res.json({ board });
      return;
    }
    const op: UpdateBoardOp = {
      id: uuidv4(),
      type: 'UPDATE_BOARD',
      boardId,
      userId: auth.userId,
      timestamp: Date.now(),
      lamport: (store.getBoardState(boardId)?.lamportClock ?? 0) + 1,
      versionVector: { ...(store.getBoardState(boardId)?.versionVector ?? {}) },
      payload: { prevValues, newValues }
    };
    try {
      permissions.checkCanApplyOperation(auth.userId, op);
    } catch (e) {
      handlePermissionError(res, e);
      return;
    }
    const result = engine.applyOperation(op);
    if (!result.success) {
      res.status(409).json({ error: result.error, conflict: result.conflict });
      return;
    }
    if (result.inverseOp && result.appliedOp) undoManager.recordInverseOp(auth.userId, boardId, result.inverseOp, result.appliedOp);
    emitOperationApplied(boardId, result.appliedOp!);
    res.json({ board: result.stateAfter.board, op: result.appliedOp });
  });

  router.delete('/boards/:boardId', (req: Request, res: Response) => {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const { boardId } = req.params;
    try {
      if (!permissions.canDeleteBoard(boardId, auth.userId)) {
        res.status(403).json({ error: 'Permission denied: cannot delete board' });
        return;
      }
    } catch (e) {
      handlePermissionError(res, e);
      return;
    }
    store.deleteBoard(boardId);
    res.json({ ok: true });
  });

  router.get('/boards/:boardId/members', (req: Request, res: Response) => {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const { boardId } = req.params;
    try {
      permissions.checkPermission(boardId, auth.userId, 'board:read');
    } catch (e) {
      handlePermissionError(res, e);
      return;
    }
    const board = store.getBoard(boardId);
    if (!board) {
      res.status(404).json({ error: 'Board not found' });
      return;
    }
    const members = board.members.map(m => {
      const u = store.getUser(m.userId);
      return { ...m, user: u };
    });
    res.json({ members });
  });

  router.post('/boards/:boardId/members', (req: Request, res: Response) => {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const { boardId } = req.params;
    const { userId, role = 'editor' } = req.body || {};
    if (!userId) {
      res.status(400).json({ error: 'userId is required' });
      return;
    }
    if (!['owner', 'editor', 'viewer'].includes(role)) {
      res.status(400).json({ error: 'invalid role' });
      return;
    }
    try {
      if (!permissions.canInviteMember(boardId, auth.userId)) {
        res.status(403).json({ error: 'Permission denied: cannot invite members' });
        return;
      }
    } catch (e) {
      handlePermissionError(res, e);
      return;
    }
    const member: BoardMember = { userId, role: role as UserRole, joinedAt: Date.now() };
    store.addMember(boardId, member);
    const user = store.getUser(userId);
    res.status(201).json({ member: { ...member, user } });
  });

  router.patch('/boards/:boardId/members/:userId', (req: Request, res: Response) => {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const { boardId, userId: targetUserId } = req.params;
    const { role } = req.body || {};
    if (!role || !['owner', 'editor', 'viewer'].includes(role)) {
      res.status(400).json({ error: 'valid role is required' });
      return;
    }
    try {
      if (!permissions.canUpdateRole(boardId, auth.userId, targetUserId, role as UserRole)) {
        res.status(403).json({ error: 'Permission denied: cannot update role' });
        return;
      }
    } catch (e) {
      handlePermissionError(res, e);
      return;
    }
    store.updateMemberRole(boardId, targetUserId, role as UserRole);
    const member = store.getMember(boardId, targetUserId);
    const user = store.getUser(targetUserId);
    res.json({ member: { ...member, user } });
  });

  router.delete('/boards/:boardId/members/:userId', (req: Request, res: Response) => {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const { boardId, userId: targetUserId } = req.params;
    const board = store.getBoard(boardId);
    if (!board) {
      res.status(404).json({ error: 'Board not found' });
      return;
    }
    try {
      if (!permissions.canRemoveMember(boardId, auth.userId, targetUserId, board.members)) {
        res.status(403).json({ error: 'Permission denied: cannot remove member' });
        return;
      }
    } catch (e) {
      handlePermissionError(res, e);
      return;
    }
    store.removeMember(boardId, targetUserId);
    res.json({ ok: true });
  });

  router.post('/boards/:boardId/undo', (req: Request, res: Response) => {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const { boardId } = req.params;
    try {
      permissions.checkPermission(boardId, auth.userId, 'board:read');
    } catch (e) {
      handlePermissionError(res, e);
      return;
    }
    const result = undoManager.undo(auth.userId, boardId);
    if (!result.success) {
      res.status(400).json({ error: result.error });
      return;
    }
    if (result.appliedOp) emitOperationApplied(boardId, result.appliedOp);
    res.json({
      ok: true,
      op: result.appliedOp,
      canUndo: undoManager.canUndo(auth.userId, boardId),
      canRedo: undoManager.canRedo(auth.userId, boardId)
    });
  });

  router.post('/boards/:boardId/redo', (req: Request, res: Response) => {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const { boardId } = req.params;
    try {
      permissions.checkPermission(boardId, auth.userId, 'board:read');
    } catch (e) {
      handlePermissionError(res, e);
      return;
    }
    const result = undoManager.redo(auth.userId, boardId);
    if (!result.success) {
      res.status(400).json({ error: result.error });
      return;
    }
    if (result.appliedOp) emitOperationApplied(boardId, result.appliedOp);
    res.json({
      ok: true,
      op: result.appliedOp,
      canUndo: undoManager.canUndo(auth.userId, boardId),
      canRedo: undoManager.canRedo(auth.userId, boardId)
    });
  });

  router.get('/boards/:boardId/operations', (req: Request, res: Response) => {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const { boardId } = req.params;
    try {
      permissions.checkPermission(boardId, auth.userId, 'board:read');
    } catch (e) {
      handlePermissionError(res, e);
      return;
    }
    const ops = store.getAllOperations(boardId);
    res.json({ operations: ops });
  });

  router.get('/boards/:boardId/audit', (req: Request, res: Response) => {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const { boardId } = req.params;
    try {
      permissions.checkPermission(boardId, auth.userId, 'board:read');
    } catch (e) {
      handlePermissionError(res, e);
      return;
    }
    const { userId, opType, since, until, limit, offset, includeRejected } = req.query;
    const result = store.queryAudit({
      boardId,
      userId: userId as string | undefined,
      opType: opType as any | undefined,
      since: since ? Number(since) : undefined,
      until: until ? Number(until) : undefined,
      limit: limit ? Number(limit) : undefined,
      offset: offset ? Number(offset) : undefined,
      includeRejected: includeRejected === 'true' || includeRejected === '1'
    });
    res.json({
      items: result.items,
      total: result.total,
      limit: limit ? Number(limit) : 100,
      offset: offset ? Number(offset) : 0
    });
  });

  router.get('/boards/:boardId/audit/export', (req: Request, res: Response) => {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const { boardId } = req.params;
    try {
      permissions.checkPermission(boardId, auth.userId, 'board:read');
    } catch (e) {
      handlePermissionError(res, e);
      return;
    }
    const board = store.getBoard(boardId);
    if (!board) {
      res.status(404).json({ error: 'Board not found' });
      return;
    }
    const { userId, opType, since, until, format = 'json', includeRejected } = req.query;
    const { items } = store.queryAudit({
      boardId,
      userId: userId as string | undefined,
      opType: opType as any | undefined,
      since: since ? Number(since) : undefined,
      until: until ? Number(until) : undefined,
      limit: 10000,
      offset: 0,
      includeRejected: includeRejected === 'true' || includeRejected === '1'
    });

    const memberMap = new Map<ID, string>();
    for (const m of board.members) {
      const u = store.getUser(m.userId);
      memberMap.set(m.userId, u?.name ?? m.userId);
    }

    if (format === 'csv') {
      const header = ['timestamp', 'opId', 'opType', 'userId', 'userName', 'boardId', 'boardTitle', 'status', 'rejectionReason', 'conflictStrategy', 'compensatesOpId', 'undoneByOpId', 'redoneByOpId'];
      const rows = items.map(op => [
        new Date(op.timestamp).toISOString(),
        op.id,
        op.type,
        op.userId,
        memberMap.get(op.userId) ?? '',
        boardId,
        board.title,
        op.status ?? '',
        op.rejectionReason ?? '',
        op.conflictResolution?.strategy ?? '',
        op.compensatesOpId ?? '',
        op.undoneByOpId ?? '',
        op.redoneByOpId ?? ''
      ].map(v => `"${String(v).replace(/"/g, '""')}"`).join(','));
      const csv = [header.join(','), ...rows].join('\n');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="audit-${boardId}-${Date.now()}.csv"`);
      res.send('\ufeff' + csv);
      return;
    }

    const enriched = items.map(op => ({
      ...op,
      userName: memberMap.get(op.userId) ?? op.userId,
      boardTitle: board.title
    }));
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="audit-${boardId}-${Date.now()}.json"`);
    res.json({
      board: { id: board.id, title: board.title },
      exportedAt: Date.now(),
      count: enriched.length,
      items: enriched
    });
  });

  router.get('/boards/:boardId/audit/:opId', (req: Request, res: Response) => {
    const auth = requireAuth(req, res);
    if (!auth) return;
    const { boardId, opId } = req.params;
    try {
      permissions.checkPermission(boardId, auth.userId, 'board:read');
    } catch (e) {
      handlePermissionError(res, e);
      return;
    }
    const board = store.getBoard(boardId);
    if (!board) {
      res.status(404).json({ error: 'Board not found' });
      return;
    }
    const detail = store.getAuditDetail(boardId, opId);
    if (!detail.operation) {
      res.status(404).json({ error: 'Operation not found' });
      return;
    }
    const user = store.getUser(detail.operation.userId);
    const state = store.getBoardState(boardId);

    let finalSnapshot: any = undefined;
    const op = detail.operation;
    if (op.type === 'CREATE_CARD' || op.type === 'UPDATE_CARD' || op.type === 'MOVE_CARD') {
      const cardId = (op.payload as any).cardId;
      const card = store.getCard(cardId);
      if (card) finalSnapshot = { type: 'card', id: cardId, state: card };
    } else if (op.type === 'DELETE_CARD') {
      finalSnapshot = { type: 'card', id: (op.payload as any).cardId, state: (op.payload as any).cardSnapshot, deleted: true };
    } else if (op.type === 'CREATE_COLUMN' || op.type === 'UPDATE_COLUMN' || op.type === 'MOVE_COLUMN') {
      const colId = (op.payload as any).columnId;
      const col = store.getColumn(colId);
      if (col) finalSnapshot = { type: 'column', id: colId, state: col };
    } else if (op.type === 'DELETE_COLUMN') {
      finalSnapshot = { type: 'column', id: (op.payload as any).columnId, state: (op.payload as any).columnSnapshot, deleted: true };
    }
    if (!finalSnapshot && op.conflictResolution?.finalSnapshot) {
      finalSnapshot = op.conflictResolution.finalSnapshot;
    }

    res.json({
      operation: detail.operation,
      userName: user?.name,
      boardTitle: board?.title,
      originalOp: detail.originalOp,
      undoOp: detail.undoOp,
      redoOp: detail.redoOp,
      winnerOp: detail.operation.conflictResolution?.winnerOp,
      loserOp: detail.loserOp,
      finalSnapshot,
      rejectionReason: detail.operation.rejectionReason,
      conflictResolution: detail.operation.conflictResolution,
      latestVersionVector: state?.versionVector
    });
  });

  return router;
}
