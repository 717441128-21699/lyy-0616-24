import express from 'express';
import cors from 'cors';
import http from 'http';
import { InMemoryStore } from './store';
import { PermissionService } from './permissions';
import { OperationEngine } from './operation-engine';
import { UndoManager } from './undo-manager';
import { createAuthMiddleware, createAuthRoutes } from './middleware/auth';
import { createKanbanRouter } from './routes/kanban';
import { RealtimeServer } from './realtime';
import { Operation, ID } from './types';

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

const store = new InMemoryStore();
const permissions = new PermissionService(store);
const engine = new OperationEngine(store);
const undoManager = new UndoManager(store, engine, permissions);

const broadcastOp = (boardId: ID, op: Operation, _sourceSocketId?: string) => {
};

const app = express();

app.use(cors({ origin: '*', credentials: true }));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

app.use((req, res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.path}`,
    req.auth ? `user=${req.auth.userId}` : '');
  next();
});

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    uptime: process.uptime(),
    memory: process.memoryUsage(),
    timestamp: Date.now()
  });
});

app.use(createAuthRoutes(store));

app.use(createAuthMiddleware(store));

const kanbanRouter = createKanbanRouter({
  store,
  permissions,
  engine,
  undoManager,
  broadcastOp
});
app.use('/api', kanbanRouter);

app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error('Error:', err);
  res.status(err.status || 500).json({
    error: err.message || 'Internal Server Error',
    ...(process.env.NODE_ENV !== 'production' && { stack: err.stack })
  });
});

app.use((req, res) => {
  res.status(404).json({ error: 'Not Found', path: req.path });
});

const httpServer = http.createServer(app);

const realtime = new RealtimeServer(httpServer, {
  store,
  permissions,
  engine,
  undoManager
});

const originalBroadcast = broadcastOp;
(kanbanRouter as any)._realtime = realtime;

httpServer.listen(PORT, () => {
  console.log(`\n🚀 Collaborative Kanban Server`);
  console.log(`📡 HTTP listening on http://localhost:${PORT}`);
  console.log(`🔌 WebSocket on ws://localhost:${PORT}`);
  console.log(`\n📋 Endpoints:`);
  console.log(`   POST /auth/login       - Login with existing user`);
  console.log(`   POST /auth/register    - Register new user`);
  console.log(`   GET  /health           - Health check`);
  console.log(`\n🔐 Protected (Authorization: Bearer <token>):`);
  console.log(`   GET    /api/boards               - List user's boards`);
  console.log(`   POST   /api/boards               - Create board`);
  console.log(`   GET    /api/boards/:id           - Get board state`);
  console.log(`   PUT    /api/boards/:id           - Update board`);
  console.log(`   DELETE /api/boards/:id           - Delete board`);
  console.log(`   GET    /api/boards/:id/members   - List members`);
  console.log(`   POST   /api/boards/:id/members   - Invite member`);
  console.log(`   PATCH  /api/boards/:id/members/u - Update member role`);
  console.log(`   DELETE /api/boards/:id/members/u - Remove member`);
  console.log(`   POST   /api/boards/:id/undo      - Undo last action`);
  console.log(`   POST   /api/boards/:id/redo      - Redo last undone`);
  console.log(`   GET    /api/boards/:id/operations- Full operation log`);
  console.log(`   GET    /api/boards/:id/audit     - Audit query (filter+page)`);
  console.log(`   GET    /api/boards/:id/audit/:oid- Audit detail (with links)`);
  console.log(`   GET    /api/boards/:id/audit/export - Export audit (JSON/CSV)`);
  console.log(`\n💡 Socket.IO events:`);
  console.log(`   board:join / board:leave         - Join/leave board room`);
  console.log(`   op:submit                         - Submit collaborative operation`);
  console.log(`   board:sync                        - Sync after reconnect`);
  console.log(`   board:undo / board:redo           - Realtime undo/redo`);
  console.log(`   presence:focus                    - Report focus`);
  console.log(`\n📖 See DESIGN.md for architecture details & conflict resolution.\n`);
});

export { app, httpServer, realtime, store, engine, permissions, undoManager };
