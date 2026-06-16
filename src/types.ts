export type ID = string;

export type UserRole = 'owner' | 'editor' | 'viewer';

export interface User {
  id: ID;
  name: string;
  avatar?: string;
}

export interface BoardMember {
  userId: ID;
  role: UserRole;
  joinedAt: number;
}

export interface Card {
  id: ID;
  title: string;
  description?: string;
  columnId: ID;
  orderKey: string;
  createdAt: number;
  createdBy: ID;
  updatedAt: number;
  updatedBy: ID;
  labels?: string[];
  dueDate?: number;
  assignees?: ID[];
}

export interface Column {
  id: ID;
  title: string;
  boardId: ID;
  orderKey: string;
  createdAt: number;
  createdBy: ID;
  updatedAt: number;
  updatedBy: ID;
}

export interface Board {
  id: ID;
  title: string;
  description?: string;
  members: BoardMember[];
  createdAt: number;
  createdBy: ID;
  updatedAt: number;
}

export type OperationType =
  | 'CREATE_CARD'
  | 'UPDATE_CARD'
  | 'DELETE_CARD'
  | 'MOVE_CARD'
  | 'CREATE_COLUMN'
  | 'UPDATE_COLUMN'
  | 'DELETE_COLUMN'
  | 'MOVE_COLUMN'
  | 'UPDATE_BOARD'
  | 'UNDO'
  | 'REDO';

export type OperationStatus = 'applied' | 'rejected';

export interface BaseOperation {
  id: ID;
  type: OperationType;
  boardId: ID;
  userId: ID;
  timestamp: number;
  /** 逻辑时钟 Lamport timestamp */
  lamport: number;
  /** 版本向量 - 每个用户的操作计数 */
  versionVector: Record<ID, number>;
  /** 客户端生成的用于幂等去重 */
  clientOpId?: string;
  /** 操作执行结果状态 */
  status?: OperationStatus;
  /** 被拒绝时的原因 */
  rejectionReason?: string;
  /** 冲突处理策略及结果（如有冲突） */
  conflictResolution?: ConflictResolution;
  /** undo/redo 操作：补偿了哪个原始操作 */
  compensatesOpId?: ID;
  /** 原操作：被哪个 undo 操作撤销了 */
  undoneByOpId?: ID;
  /** 原操作：被哪个 redo 操作重做了 */
  redoneByOpId?: ID;
}

export interface CreateCardOp extends BaseOperation {
  type: 'CREATE_CARD';
  payload: {
    cardId: ID;
    columnId: ID;
    title: string;
    description?: string;
    /** 客户端可传，服务端会用 afterCardId 重新生成，忽略此值 */
    orderKey?: string;
    labels?: string[];
    dueDate?: number;
    assignees?: ID[];
    /** 服务端根据此字段在目标列中定位插入点，null=列首 */
    afterCardId?: ID | null;
  };
}

export interface UpdateCardOp extends BaseOperation {
  type: 'UPDATE_CARD';
  payload: {
    cardId: ID;
    prevValues: Partial<Card>;
    newValues: Partial<Card>;
  };
}

export interface DeleteCardOp extends BaseOperation {
  type: 'DELETE_CARD';
  payload: {
    cardId: ID;
    cardSnapshot: Card;
  };
}

export interface MoveCardOp extends BaseOperation {
  type: 'MOVE_CARD';
  payload: {
    cardId: ID;
    fromColumnId: ID;
    toColumnId: ID;
    /** 客户端可传旧值，服务端从状态中读取 */
    prevOrderKey?: string;
    /** 客户端可传，服务端会用 afterCardId 重新生成，忽略此值 */
    newOrderKey?: string;
    /** 服务端根据此字段在目标列中定位插入点，null=列首 */
    afterCardId?: ID | null;
  };
}

export interface CreateColumnOp extends BaseOperation {
  type: 'CREATE_COLUMN';
  payload: {
    columnId: ID;
    title: string;
    /** 客户端可传，服务端会用 afterColumnId 重新生成 */
    orderKey?: string;
    /** 仅在撤销 DELETE_COLUMN 时使用：还原该列的所有卡片快照（全字段保留） */
    restoreCards?: Card[];
    /** 服务端根据此字段在列列表中定位插入点，null=最前 */
    afterColumnId?: ID | null;
  };
}

export interface UpdateColumnOp extends BaseOperation {
  type: 'UPDATE_COLUMN';
  payload: {
    columnId: ID;
    prevValues: Partial<Column>;
    newValues: Partial<Column>;
  };
}

export interface DeleteColumnOp extends BaseOperation {
  type: 'DELETE_COLUMN';
  payload: {
    columnId: ID;
    columnSnapshot: Column;
    /** 删除列时其中的卡片快照 */
    affectedCards: Card[];
  };
}

export interface MoveColumnOp extends BaseOperation {
  type: 'MOVE_COLUMN';
  payload: {
    columnId: ID;
    /** 客户端可传旧值，服务端从状态中读取 */
    prevOrderKey?: string;
    /** 客户端可传，服务端会用 afterColumnId 重新生成 */
    newOrderKey?: string;
    /** 服务端根据此字段在列列表中定位插入点，null=最前 */
    afterColumnId?: ID | null;
  };
}

export interface UpdateBoardOp extends BaseOperation {
  type: 'UPDATE_BOARD';
  payload: {
    prevValues: Partial<Board>;
    newValues: Partial<Board>;
  };
}

export interface UndoOp extends BaseOperation {
  type: 'UNDO';
  payload: {
    /** 被撤销的原始操作 ID */
    originalOpId: ID;
    /** 被撤销的原始操作类型 */
    originalOpType: OperationType;
    /** 实际执行的补偿操作（反向操作） */
    inverseOp: Operation;
  };
}

export interface RedoOp extends BaseOperation {
  type: 'REDO';
  payload: {
    /** 重做的原始操作 ID */
    originalOpId: ID;
    /** 重做的原始操作类型 */
    originalOpType: OperationType;
    /** 实际执行的重做操作 */
    redoOp: Operation;
  };
}

export type Operation =
  | CreateCardOp
  | UpdateCardOp
  | DeleteCardOp
  | MoveCardOp
  | CreateColumnOp
  | UpdateColumnOp
  | DeleteColumnOp
  | MoveColumnOp
  | UpdateBoardOp
  | UndoOp
  | RedoOp;

export type InverseOperation = Operation;

export interface AuditQuery {
  boardId: ID;
  userId?: ID;
  opType?: OperationType;
  since?: number;
  until?: number;
  limit?: number;
  offset?: number;
  includeRejected?: boolean;
}

export interface ConflictResolution {
  resolved: boolean;
  /** 是否丢弃 incoming 操作 */
  discardIncoming?: boolean;
  /** 是否需要修改 incoming 操作后应用 */
  modifiedOperation?: Operation;
  /** 是否需要额外生成补偿操作 */
  compensatingOp?: Operation;
  strategy: 'LWW' | 'MERGE' | 'FIRST_WINS' | 'REJECT';
  reason: string;
  /** 并发中胜出的操作详情（客户端可据此回滚 UI 到正确状态） */
  winnerOp?: Operation;
  /** 受影响实体（卡片/列）的最终快照，便于客户端直接应用最新值而无需重放 */
  finalSnapshot?: {
    type: 'card' | 'column' | 'board';
    id: ID;
    state: Partial<Card> | Partial<Column> | Partial<Board>;
  };
}

export interface OperationResult {
  success: boolean;
  appliedOp?: Operation;
  inverseOp?: InverseOperation;
  conflict?: ConflictResolution;
  stateAfter: BoardState;
  error?: string;
  /** 当操作被拒绝时，供客户端回滚 UI 的权威实体快照（与服务端最终态一致） */
  rollbackSnapshots?: Array<{
    type: 'card' | 'column' | 'board';
    id: ID;
    state: any;
  }>;
}

export interface BoardState {
  board: Board;
  columns: Column[];
  cards: Card[];
  /** 全局逻辑时钟 */
  lamportClock: number;
  /** 版本向量 */
  versionVector: Record<ID, number>;
}

export interface UserUndoStack {
  userId: ID;
  undoStack: InverseOperation[];
  redoStack: Operation[];
}

export interface AuthTokenPayload {
  userId: ID;
  name: string;
  iat?: number;
  exp?: number;
}

export interface RealtimeEvent {
  type: 'OPERATION_APPLIED' | 'CONFLICT_RESOLVED' | 'USER_CONNECTED' | 'USER_DISCONNECTED' | 'PRESENCE_UPDATE' | 'OPERATION_UNDONE' | 'OPERATION_REDONE';
  boardId: ID;
  timestamp: number;
  payload: any;
}

export interface SyncRequest {
  boardId: ID;
  /** 客户端最后收到的版本向量 */
  lastVersionVector: Record<ID, number>;
  /** 客户端本地待同步的操作 */
  pendingOps: Operation[];
}

export interface SyncResponse {
  /** 远端补发操作：其他用户在我离线期间做的、我需要重新应用到 UI 的操作 */
  opsToApply: Operation[];
  /** 本地接受操作：我在离线期间提交、服务端也成功接收的操作（前端可从 pending 队列中移除） */
  acceptedOps: Array<{ opId: ID; clientOpId?: string; appliedOp: Operation }>;
  /** 本地拒绝操作：我在离线期间提交、但服务端因冲突或权限拒绝的操作（前端需回滚对应 UI） */
  rejectedOps: Array<{
    opId: ID;
    clientOpId?: string;
    reason: string;
    code?: string;
    /** 服务端当前该实体的最终状态，前端可直接覆盖 */
    rollbackSnapshots?: OperationResult['rollbackSnapshots'];
  }>;
  /** 服务端最新状态快照（全量同步模式下发） */
  latestState?: BoardState;
  /** 需要全量同步 */
  fullSyncRequired: boolean;
  /** 服务端最新版本向量 */
  latestVersionVector: Record<ID, number>;
}

export interface AuditDetailQuery {
  boardId: ID;
  opId: ID;
}

export interface AuditDetailResponse {
  operation: Operation;
  userName?: string;
  boardTitle?: string;
  /** 如果是 undo/redo：对应的原始操作 */
  originalOp?: Operation;
  /** 如果是原始操作：撤销它的 undo 操作 */
  undoOp?: Operation;
  /** 如果是原始操作：重做它的 redo 操作 */
  redoOp?: Operation;
  /** 冲突中胜出的操作（如果有冲突） */
  winnerOp?: Operation;
  /** 冲突中被拒的操作（如果当前操作是 winner，这里是 loser） */
  loserOp?: Operation;
  /** 受影响实体最终状态快照（卡片/列） */
  finalSnapshot?: {
    type: 'card' | 'column' | 'board';
    id: ID;
    state: Partial<Card> | Partial<Column> | Partial<Board>;
  };
  /** 拒绝原因（被拒时） */
  rejectionReason?: string;
  /** 冲突处理结果 */
  conflictResolution?: ConflictResolution;
}

export interface PresenceInfo {
  userId: ID;
  userName: string;
  socketId: string;
  connectedAt: number;
  /** 当前聚焦的卡片ID或列ID */
  focusedOn?: { type: 'card' | 'column' | 'board'; id?: ID };
}
