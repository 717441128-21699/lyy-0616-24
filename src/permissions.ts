import { UserRole, ID, Operation, BoardMember } from './types';
import { IStore } from './store';

export class PermissionDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermissionDeniedError';
  }
}

const ROLE_PERMISSIONS: Record<UserRole, Set<string>> = {
  owner: new Set([
    'board:read', 'board:update', 'board:delete',
    'column:create', 'column:update', 'column:delete', 'column:move',
    'card:create', 'card:update', 'card:delete', 'card:move',
    'member:invite', 'member:remove', 'member:update_role'
  ]),
  editor: new Set([
    'board:read',
    'column:create', 'column:update', 'column:move',
    'card:create', 'card:update', 'card:delete', 'card:move',
    'member:invite'
  ]),
  viewer: new Set([
    'board:read'
  ])
};

function opTypeToPermission(opType: Operation['type']): string | null {
  switch (opType) {
    case 'UPDATE_BOARD': return 'board:update';
    case 'CREATE_COLUMN': return 'column:create';
    case 'UPDATE_COLUMN': return 'column:update';
    case 'DELETE_COLUMN': return 'column:delete';
    case 'MOVE_COLUMN': return 'column:move';
    case 'CREATE_CARD': return 'card:create';
    case 'UPDATE_CARD': return 'card:update';
    case 'DELETE_CARD': return 'card:delete';
    case 'MOVE_CARD': return 'card:move';
    default: return null;
  }
}

export class PermissionService {
  private store: IStore;

  constructor(store: IStore) {
    this.store = store;
  }

  getRole(boardId: ID, userId: ID): UserRole | null {
    const member = this.store.getMember(boardId, userId);
    return member?.role ?? null;
  }

  hasPermission(boardId: ID, userId: ID, permission: string): boolean {
    const role = this.getRole(boardId, userId);
    if (!role) return false;
    return ROLE_PERMISSIONS[role].has(permission);
  }

  checkPermission(boardId: ID, userId: ID, permission: string): void {
    if (!this.hasPermission(boardId, userId, permission)) {
      const role = this.getRole(boardId, userId);
      throw new PermissionDeniedError(
        `User ${userId} with role ${role ?? 'none'} lacks permission: ${permission}`
      );
    }
  }

  canApplyOperation(userId: ID, op: Operation): boolean {
    const perm = opTypeToPermission(op.type);
    if (!perm) return true;
    return this.hasPermission(op.boardId, userId, perm);
  }

  checkCanApplyOperation(userId: ID, op: Operation): void {
    const perm = opTypeToPermission(op.type);
    if (!perm) return;
    this.checkPermission(op.boardId, userId, perm);
  }

  canReadBoard(boardId: ID, userId: ID): boolean {
    return this.hasPermission(boardId, userId, 'board:read');
  }

  canInviteMember(boardId: ID, userId: ID): boolean {
    return this.hasPermission(boardId, userId, 'member:invite');
  }

  canRemoveMember(boardId: ID, userId: ID, targetUserId: ID, currentMembers: BoardMember[]): boolean {
    const actorRole = this.getRole(boardId, userId);
    if (actorRole !== 'owner') return false;
    const targetMember = currentMembers.find(m => m.userId === targetUserId);
    if (!targetMember) return false;
    if (targetMember.role === 'owner') {
      const ownerCount = currentMembers.filter(m => m.role === 'owner').length;
      return ownerCount > 1;
    }
    return true;
  }

  canUpdateRole(boardId: ID, userId: ID, targetUserId: ID, newRole: UserRole): boolean {
    const actorRole = this.getRole(boardId, userId);
    if (actorRole !== 'owner') return false;
    if (newRole === 'owner' && userId !== targetUserId) {
      return true;
    }
    const targetMember = this.store.getMember(boardId, targetUserId);
    if (!targetMember) return false;
    if (targetMember.role === 'owner') {
      const members = this.store.getBoard(boardId)?.members ?? [];
      const ownerCount = members.filter(m => m.role === 'owner').length;
      if (ownerCount <= 1) return false;
    }
    return true;
  }

  canDeleteBoard(boardId: ID, userId: ID): boolean {
    return this.hasPermission(boardId, userId, 'board:delete');
  }
}
