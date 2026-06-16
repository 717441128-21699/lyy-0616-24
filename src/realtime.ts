import { Server as HttpServer } from 'http';
import { Server, Socket } from 'socket.io';
import { IStore } from './store';
import { PermissionService, PermissionDeniedError } from './permissions';
import { OperationEngine } from './operation-engine';
import { UndoManager } from './undo-manager';
import { verifyToken } from './middleware/auth';
import {
  Operation, ID, SyncRequest, SyncResponse, PresenceInfo,
  CreateCardOp, UpdateCardOp, DeleteCardOp, MoveCardOp,
  CreateColumnOp, UpdateColumnOp, DeleteColumnOp, MoveColumnOp, UpdateBoardOp
} from './types';
import { v4 as uuidv4 } from 'uuid';
import { onOperationApplied } from './op-bus';

export interface RealtimeOptions {
  store: IStore;
  permissions: PermissionService;
  engine: OperationEngine;
  undoManager: UndoManager;
}

export interface SocketAuth {
  userId: ID;
  name: string;
}

declare module 'socket.io' {
  interface Socket {
    authData?: SocketAuth;
    joinedBoards?: Set<ID>;
  }
}

export class RealtimeServer {
  private io: Server;
  private store: IStore;
  private permissions: PermissionService;
  private engine: OperationEngine;
  private undoManager: UndoManager;

  constructor(httpServer: HttpServer, options: RealtimeOptions) {
    const { store, permissions, engine, undoManager } = options;
    this.store = store;
    this.permissions = permissions;
    this.engine = engine;
    this.undoManager = undoManager;

    this.io = new Server(httpServer, {
      cors: { origin: '*', methods: ['GET', 'POST'] },
      transports: ['websocket', 'polling'],
      pingInterval: 25000,
      pingTimeout: 20000
    });

    this.io.use((socket, next) => {
      const token = (socket.handshake.auth?.token) || (socket.handshake.query?.token as string);
      if (!token) {
        next(new Error('Authentication required'));
        return;
      }
      const payload = verifyToken(token);
      if (!payload) {
        next(new Error('Invalid token'));
        return;
      }
      socket.authData = { userId: payload.userId, name: payload.name };
      socket.joinedBoards = new Set();
      next();
    });

    this.io.on('connection', (socket) => this.onConnection(socket));

    onOperationApplied((boardId, op, sourceSocketId) => {
      this.broadcastOperation(boardId, op, sourceSocketId);
    });
  }

  private onConnection(socket: Socket) {
    const auth = socket.authData!;
    this.store.getUserOrCreate(auth.userId, auth.name);

    socket.on('board:join', (payload: { boardId: ID; lastVersionVector?: Record<ID, number>; pendingOps?: Operation[] }, ack) => {
      this.onBoardJoin(socket, payload).then(result => ack && ack(result)).catch(err => ack && ack({ ok: false, error: err.message }));
    });

    socket.on('board:leave', ({ boardId }: { boardId: ID }) => {
      this.onBoardLeave(socket, boardId);
    });

    socket.on('op:submit', (op: Operation, ack) => {
      this.onOperationSubmit(socket, op).then(result => ack && ack(result)).catch(err => ack && ack({ ok: false, error: err.message }));
    });

    socket.on('board:sync', (req: SyncRequest, ack) => {
      this.onSync(socket, req).then(result => ack && ack(result)).catch(err => ack && ack({ ok: false, error: err.message }));
    });

    socket.on('presence:focus', ({ boardId, focusedOn }: { boardId: ID; focusedOn: PresenceInfo['focusedOn'] }) => {
      this.onPresenceFocus(socket, boardId, focusedOn);
    });

    socket.on('board:undo', ({ boardId }: { boardId: ID }, ack) => {
      this.onUndo(socket, boardId).then(r => ack && ack(r)).catch(err => ack && ack({ ok: false, error: err.message }));
    });

    socket.on('board:redo', ({ boardId }: { boardId: ID }, ack) => {
      this.onRedo(socket, boardId).then(r => ack && ack(r)).catch(err => ack && ack({ ok: false, error: err.message }));
    });

    socket.on('disconnect', () => {
      this.onDisconnect(socket);
    });
  }

  private async onBoardJoin(socket: Socket, payload: { boardId: ID; lastVersionVector?: Record<ID, number>; pendingOps?: Operation[] }): Promise<any> {
    const { boardId, lastVersionVector = {}, pendingOps = [] } = payload;
    const auth = socket.authData!;

    try {
      this.permissions.checkPermission(boardId, auth.userId, 'board:read');
    } catch (e: any) {
      return { ok: false, error: e.message };
    }

    const state = this.store.getBoardState(boardId);
    if (!state) return { ok: false, error: 'Board not found' };

    socket.join(`board:${boardId}`);
    socket.joinedBoards!.add(boardId);

    const presence: PresenceInfo = {
      userId: auth.userId,
      userName: auth.name,
      socketId: socket.id,
      connectedAt: Date.now()
    };
    this.store.addPresence(boardId, presence);

    let syncResult: SyncResponse | null = null;
    if (Object.keys(lastVersionVector).length > 0 || pendingOps.length > 0) {
      syncResult = await this.performSync(socket, { boardId, lastVersionVector, pendingOps });
    }

    socket.to(`board:${boardId}`).emit('user:connected', {
      boardId,
      presence,
      presences: this.store.getPresences(boardId)
    });

    return {
      ok: true,
      state: syncResult?.fullSyncRequired ? syncResult.latestState : state,
      opsToApply: syncResult?.opsToApply ?? [],
      acceptedOps: syncResult?.acceptedOps ?? [],
      rejectedOps: syncResult?.rejectedOps ?? [],
      fullSyncRequired: syncResult?.fullSyncRequired ?? false,
      latestVersionVector: syncResult?.latestVersionVector ?? state.versionVector,
      presences: this.store.getPresences(boardId),
      members: state.board.members,
      canUndo: this.undoManager.canUndo(auth.userId, boardId),
      canRedo: this.undoManager.canRedo(auth.userId, boardId)
    };
  }

  private onBoardLeave(socket: Socket, boardId: ID) {
    socket.leave(`board:${boardId}`);
    socket.joinedBoards?.delete(boardId);
    this.store.removePresence(boardId, socket.id);
    socket.to(`board:${boardId}`).emit('user:disconnected', {
      boardId,
      socketId: socket.id,
      userId: socket.authData?.userId,
      presences: this.store.getPresences(boardId)
    });
  }

  private onPresenceFocus(socket: Socket, boardId: ID, focusedOn: PresenceInfo['focusedOn']) {
    if (!socket.joinedBoards?.has(boardId)) return;
    this.store.updatePresenceFocus(boardId, socket.id, focusedOn);
    socket.to(`board:${boardId}`).emit('presence:update', {
      boardId,
      socketId: socket.id,
      userId: socket.authData?.userId,
      focusedOn,
      presences: this.store.getPresences(boardId)
    });
  }

  private async onOperationSubmit(socket: Socket, op: Operation): Promise<any> {
    const auth = socket.authData!;
    if (!socket.joinedBoards?.has(op.boardId)) {
      return { ok: false, error: 'Not joined to this board' };
    }

    const memStore = this.store as any;
    if (op.clientOpId && memStore.hasClientOp && memStore.hasClientOp(op.boardId, op.clientOpId)) {
      return { ok: true, idempotent: true, opId: op.id };
    }

    op.userId = auth.userId;
    op.timestamp = op.timestamp || Date.now();

    try {
      this.permissions.checkCanApplyOperation(auth.userId, op);
    } catch (e: any) {
      return { ok: false, error: e.message, code: 'PERMISSION_DENIED' };
    }

    const result = this.engine.applyOperation(op);
    if (!result.success) {
      return {
        ok: false,
        error: result.error,
        code: 'OPERATION_REJECTED' as string,
        conflict: result.conflict,
        rollbackSnapshots: result.rollbackSnapshots,
        winnerOp: result.conflict?.winnerOp,
        finalSnapshot: result.conflict?.finalSnapshot,
        latestVersionVector: result.stateAfter.versionVector
      };
    }

    if (result.inverseOp && result.appliedOp) {
      this.undoManager.recordInverseOp(auth.userId, op.boardId, result.inverseOp, result.appliedOp);
    }

    const applied = result.appliedOp!;
    this.broadcastOperation(op.boardId, applied, socket.id);

    return {
      ok: true,
      appliedOp: applied,
      conflict: result.conflict,
      latestVersionVector: result.stateAfter.versionVector,
      lamportClock: result.stateAfter.lamportClock,
      canUndo: this.undoManager.canUndo(auth.userId, op.boardId),
      canRedo: this.undoManager.canRedo(auth.userId, op.boardId)
    };
  }

  broadcastOperation(boardId: ID, op: Operation, sourceSocketId?: string) {
    const room = `board:${boardId}`;
    if (sourceSocketId) {
      this.io.to(room).except(sourceSocketId).emit('op:applied', {
        boardId,
        op,
        timestamp: Date.now()
      });
    } else {
      this.io.to(room).emit('op:applied', {
        boardId,
        op,
        timestamp: Date.now()
      });
    }
    this.io.to(room).emit('presence:update', {
      boardId,
      presences: this.store.getPresences(boardId)
    });
  }

  private async performSync(socket: Socket, req: SyncRequest): Promise<SyncResponse> {
    const auth = socket.authData!;
    const state = this.store.getBoardState(req.boardId);
    if (!state) throw new Error('Board not found');

    const rejectedOps: SyncResponse['rejectedOps'] = [];
    const acceptedOps: SyncResponse['acceptedOps'] = [];
    const opsToApply: Operation[] = [];

    const relation = this.compareVVs(req.lastVersionVector, state.versionVector);
    const fullSyncRequired = relation === 'DIVERGED_TOO_MUCH' ||
      this.store.getAllOperations(req.boardId).length > 1000;

    const pushAccepted = (original: Operation, applied: Operation) => {
      acceptedOps.push({
        opId: original.id,
        clientOpId: original.clientOpId,
        appliedOp: applied
      });
    };
    const pushRejected = (original: Operation, reason: string, code?: string, rollbackSnapshots?: any) => {
      rejectedOps.push({
        opId: original.id,
        clientOpId: original.clientOpId,
        reason,
        code,
        rollbackSnapshots
      });
    };

    if (fullSyncRequired) {
      for (const pendingOp of req.pendingOps) {
        pendingOp.userId = auth.userId;
        const memStore = this.store as any;
        if (pendingOp.clientOpId && memStore.hasClientOp && memStore.hasClientOp(req.boardId, pendingOp.clientOpId)) {
          pushAccepted(pendingOp, pendingOp);
          continue;
        }
        try {
          this.permissions.checkCanApplyOperation(auth.userId, pendingOp);
          const r = this.engine.applyOperation(pendingOp);
          if (r.success && r.appliedOp) {
            if (r.inverseOp) this.undoManager.recordInverseOp(auth.userId, req.boardId, r.inverseOp, r.appliedOp);
            this.broadcastOperation(req.boardId, r.appliedOp, socket.id);
            pushAccepted(pendingOp, r.appliedOp);
          } else {
            pushRejected(pendingOp, r.error ?? 'rejected', 'OPERATION_REJECTED', r.rollbackSnapshots);
          }
        } catch (e: any) {
          pushRejected(pendingOp, e.message, e.name === 'PermissionDeniedError' ? 'PERMISSION_DENIED' : 'ERROR');
        }
      }
      const finalState = this.store.getBoardState(req.boardId)!;
      const allOps = this.store.getAllOperations(req.boardId);
      const remoteAppliedOps = allOps.filter(op => op.userId !== auth.userId && op.status === 'applied');
      return {
        opsToApply: remoteAppliedOps,
        acceptedOps,
        rejectedOps,
        latestState: finalState,
        fullSyncRequired: true,
        latestVersionVector: finalState.versionVector
      };
    }

    const missedOps = this.store.getOperationsAfter(req.boardId, req.lastVersionVector);
    opsToApply.push(...missedOps.filter(op => op.userId !== auth.userId && op.status === 'applied'));

    for (const pendingOp of req.pendingOps) {
      pendingOp.userId = auth.userId;
      const memStore = this.store as any;
      if (pendingOp.clientOpId && memStore.hasClientOp && memStore.hasClientOp(req.boardId, pendingOp.clientOpId)) {
        pushAccepted(pendingOp, pendingOp);
        continue;
      }
      try {
        this.permissions.checkCanApplyOperation(auth.userId, pendingOp);
        for (const alreadyApplied of opsToApply.slice()) {
          pendingOp.versionVector = this.mergeVV(pendingOp.versionVector, alreadyApplied.versionVector);
        }
        const r = this.engine.applyOperation(pendingOp);
        if (r.success && r.appliedOp) {
          if (r.inverseOp) this.undoManager.recordInverseOp(auth.userId, req.boardId, r.inverseOp, r.appliedOp);
          this.broadcastOperation(req.boardId, r.appliedOp, socket.id);
          const finalOpsAfterApply = this.store.getOperationsAfter(req.boardId, this.latestVVOfOps(opsToApply));
          opsToApply.push(...finalOpsAfterApply.filter(op => op.userId !== auth.userId && op.status === 'applied'));
          pushAccepted(pendingOp, r.appliedOp);
        } else {
          pushRejected(pendingOp, r.error ?? 'rejected', 'OPERATION_REJECTED', r.rollbackSnapshots);
        }
      } catch (e: any) {
        pushRejected(pendingOp, e.message, e.name === 'PermissionDeniedError' ? 'PERMISSION_DENIED' : 'ERROR');
      }
    }

    const finalState = this.store.getBoardState(req.boardId)!;
    return {
      opsToApply,
      acceptedOps,
      rejectedOps,
      latestState: finalState,
      fullSyncRequired: false,
      latestVersionVector: finalState.versionVector
    };
  }

  private async onSync(socket: Socket, req: SyncRequest): Promise<any> {
    if (!socket.joinedBoards?.has(req.boardId)) {
      return { ok: false, error: 'Not joined to this board' };
    }
    const auth = socket.authData!;
    try {
      this.permissions.checkPermission(req.boardId, auth.userId, 'board:read');
    } catch (e: any) {
      return { ok: false, error: e.message };
    }
    const result = await this.performSync(socket, req);
    return { ok: true, ...result };
  }

  private async onUndo(socket: Socket, boardId: ID): Promise<any> {
    const auth = socket.authData!;
    if (!socket.joinedBoards?.has(boardId)) {
      return { ok: false, error: 'Not joined to this board' };
    }
    try {
      this.permissions.checkPermission(boardId, auth.userId, 'board:read');
    } catch (e: any) {
      return { ok: false, error: e.message };
    }
    const result = this.undoManager.undo(auth.userId, boardId);
    if (!result.success) {
      return { ok: false, error: result.error };
    }
    if (result.appliedOp) this.broadcastOperation(boardId, result.appliedOp, socket.id);
    return {
      ok: true,
      op: result.appliedOp,
      canUndo: this.undoManager.canUndo(auth.userId, boardId),
      canRedo: this.undoManager.canRedo(auth.userId, boardId)
    };
  }

  private async onRedo(socket: Socket, boardId: ID): Promise<any> {
    const auth = socket.authData!;
    if (!socket.joinedBoards?.has(boardId)) {
      return { ok: false, error: 'Not joined to this board' };
    }
    try {
      this.permissions.checkPermission(boardId, auth.userId, 'board:read');
    } catch (e: any) {
      return { ok: false, error: e.message };
    }
    const result = this.undoManager.redo(auth.userId, boardId);
    if (!result.success) {
      return { ok: false, error: result.error };
    }
    if (result.appliedOp) this.broadcastOperation(boardId, result.appliedOp, socket.id);
    return {
      ok: true,
      op: result.appliedOp,
      canUndo: this.undoManager.canUndo(auth.userId, boardId),
      canRedo: this.undoManager.canRedo(auth.userId, boardId)
    };
  }

  private onDisconnect(socket: Socket) {
    const boards = socket.joinedBoards ?? new Set<ID>();
    for (const boardId of boards) {
      this.store.removePresence(boardId, socket.id);
      socket.to(`board:${boardId}`).emit('user:disconnected', {
        boardId,
        socketId: socket.id,
        userId: socket.authData?.userId,
        presences: this.store.getPresences(boardId)
      });
    }
  }

  private compareVVs(client: Record<ID, number>, server: Record<ID, number>): 'BEHIND' | 'AHEAD' | 'EQUAL' | 'DIVERGED_TOO_MUCH' {
    let behind = false;
    let ahead = false;
    const allKeys = new Set([...Object.keys(client), ...Object.keys(server)]);
    let divergeCount = 0;
    for (const k of allKeys) {
      const c = client[k] ?? 0;
      const s = server[k] ?? 0;
      if (c < s) behind = true;
      if (c > s) {
        ahead = true;
        divergeCount += (c - s);
      }
    }
    if (!behind && !ahead) return 'EQUAL';
    if (!ahead && behind) return 'BEHIND';
    if (divergeCount > 50) return 'DIVERGED_TOO_MUCH';
    return behind ? 'BEHIND' : 'AHEAD';
  }

  private mergeVV(a: Record<ID, number>, b: Record<ID, number>): Record<ID, number> {
    const r: Record<ID, number> = { ...a };
    for (const [k, v] of Object.entries(b)) {
      r[k] = Math.max(r[k] ?? 0, v);
    }
    return r;
  }

  private latestVVOfOps(ops: Operation[]): Record<ID, number> {
    let vv: Record<ID, number> = {};
    for (const op of ops) {
      vv = this.mergeVV(vv, op.versionVector);
    }
    return vv;
  }
}
