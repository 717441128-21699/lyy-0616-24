import { EventEmitter } from 'events';
import { Operation, ID } from './types';

export const OpBus = new EventEmitter();

export function emitOperationApplied(boardId: ID, op: Operation, sourceSocketId?: string) {
  OpBus.emit('op:applied', boardId, op, sourceSocketId);
}

export function onOperationApplied(handler: (boardId: ID, op: Operation, sourceSocketId?: string) => void) {
  OpBus.on('op:applied', handler);
  return () => OpBus.off('op:applied', handler);
}
