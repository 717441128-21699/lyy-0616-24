"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const http_1 = __importDefault(require("http"));
const socket_io_client_1 = require("socket.io-client");
const BASE = `http://localhost:${process.env.PORT || 3001}`;
let passed = 0;
let failed = 0;
function assert(cond, msg) {
    if (cond) {
        passed++;
        console.log(`  ✅ ${msg}`);
    }
    else {
        failed++;
        console.error(`  ❌ ${msg}`);
    }
}
function post(path, body, token) {
    return new Promise((resolve, reject) => {
        const data = JSON.stringify(body);
        const url = new URL(path, BASE);
        const options = {
            hostname: url.hostname, port: url.port, path: url.pathname,
            method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
        };
        if (token)
            options.headers['Authorization'] = `Bearer ${token}`;
        const req = http_1.default.request(options, res => {
            let d = '';
            res.on('data', c => d += c);
            res.on('end', () => { try {
                resolve(JSON.parse(d));
            }
            catch {
                resolve(d);
            } });
        });
        req.on('error', reject);
        req.write(data);
        req.end();
    });
}
function get(path, token) {
    return new Promise((resolve, reject) => {
        const url = new URL(path, BASE);
        const options = {
            hostname: url.hostname, port: url.port, path: url.pathname + url.search,
            method: 'GET', headers: { Authorization: `Bearer ${token}` }
        };
        const req = http_1.default.request(options, res => {
            let d = '';
            res.on('data', c => d += c);
            res.on('end', () => { try {
                resolve(JSON.parse(d));
            }
            catch {
                resolve(d);
            } });
        });
        req.on('error', reject);
        req.end();
    });
}
function wait(ms) { return new Promise(r => setTimeout(r, ms)); }
async function createSocket(token) {
    return new Promise((resolve, reject) => {
        const socket = (0, socket_io_client_1.io)(BASE, { auth: { token }, transports: ['websocket'] });
        socket.on('connect', () => resolve(socket));
        socket.on('connect_error', reject);
        setTimeout(() => reject(new Error('socket timeout')), 5000);
    });
}
async function submitOp(socket, op) {
    return new Promise((resolve) => {
        socket.emit('op:submit', op, (ack) => resolve(ack));
    });
}
async function joinBoard(socket, boardId, vv, pending) {
    return new Promise((resolve) => {
        socket.emit('board:join', { boardId, lastVersionVector: vv || {}, pendingOps: pending || [] }, (ack) => resolve(ack));
    });
}
async function main() {
    console.log('\n🧪 Collaborative Kanban - Acceptance Tests\n');
    console.log('='.repeat(60));
    const userA = (await post('/auth/login', { userId: 'userA', name: 'Alice' })).token;
    const userB = (await post('/auth/login', { userId: 'userB', name: 'Bob' })).token;
    assert(!!userA && !!userB, 'Login two users');
    const boardRes = await post('/api/boards', { title: 'Test Board' }, userA);
    const boardId = boardRes.board.id;
    assert(!!boardId, 'Create board');
    await post(`/api/boards/${boardId}/members`, { userId: 'userB', role: 'editor' }, userA);
    const boardState = (await get(`/api/boards/${boardId}`, userA)).state;
    const columns = boardState.columns;
    assert(columns.length === 3, `Board has 3 default columns`);
    const col1 = columns[0].id;
    const col2 = columns[1].id;
    const col3 = columns[2].id;
    console.log('\n--- Test 1: Concurrent MOVE_CARD (first-wins) ---');
    {
        const sockA = await createSocket(userA);
        const sockB = await createSocket(userB);
        await joinBoard(sockA, boardId);
        await joinBoard(sockB, boardId);
        await wait(200);
        const baseVV = { ...(await get(`/api/boards/${boardId}`, userA)).state.versionVector };
        const baseLamport = (await get(`/api/boards/${boardId}`, userA)).state.lamportClock;
        const cardId = `card_concurrent_${Date.now()}`;
        const createRes = await submitOp(sockA, {
            id: `op_create_${Date.now()}`, type: 'CREATE_CARD', boardId, userId: 'userA',
            timestamp: Date.now(), lamport: baseLamport + 1, versionVector: { ...baseVV },
            payload: { cardId, columnId: col1, title: 'Concurrent Card', afterCardId: null }
        });
        assert(createRes.ok === true, 'Create card in col1');
        await wait(100);
        const vvAfterCreate = createRes.latestVersionVector;
        const lamportAfterCreate = createRes.lamportClock;
        const moveA = await submitOp(sockA, {
            id: `op_moveA_${Date.now()}`, type: 'MOVE_CARD', boardId, userId: 'userA',
            timestamp: Date.now(), lamport: lamportAfterCreate + 1,
            versionVector: { ...vvAfterCreate },
            payload: { cardId, fromColumnId: col1, toColumnId: col2, afterCardId: null }
        });
        const moveB = await submitOp(sockB, {
            id: `op_moveB_${Date.now()}`, type: 'MOVE_CARD', boardId, userId: 'userB',
            timestamp: Date.now(), lamport: lamportAfterCreate + 1,
            versionVector: { ...vvAfterCreate },
            payload: { cardId, fromColumnId: col1, toColumnId: col3, afterCardId: null }
        });
        const oneAccepted = (moveA.ok === true) !== (moveB.ok === true);
        const oneRejected = (moveA.ok === false) || (moveB.ok === false);
        assert(oneAccepted && oneRejected, 'Exactly one move accepted, one rejected');
        const rejectedResult = moveA.ok === false ? moveA : moveB;
        const acceptedResult = moveA.ok === true ? moveA : moveB;
        assert(rejectedResult.code === 'OPERATION_REJECTED', 'Rejected has code=OPERATION_REJECTED');
        assert(!!rejectedResult.rollbackSnapshots, 'Rejected has rollbackSnapshots');
        assert(!!rejectedResult.finalSnapshot, 'Rejected has finalSnapshot with card position');
        const finalState = (await get(`/api/boards/${boardId}`, userA)).state;
        const theCard = finalState.cards.find((c) => c.id === cardId);
        assert(!!theCard, 'Card still exists in final state');
        const finalCol = theCard.columnId;
        assert(finalCol === col2 || finalCol === col3, `Card in one of target columns (${finalCol})`);
        assert(finalCol !== col1, 'Card NOT in original column');
        const allCardsInWinnerCol = finalState.cards.filter((c) => c.columnId === finalCol);
        const countOfThisCard = allCardsInWinnerCol.filter((c) => c.id === cardId).length;
        assert(countOfThisCard === 1, 'Card appears exactly once in winner column');
        sockA.disconnect();
        sockB.disconnect();
    }
    console.log('\n--- Test 2: Server-assigned orderKey (consecutive same-position inserts) ---');
    {
        const sockA = await createSocket(userA);
        await joinBoard(sockA, boardId);
        await wait(200);
        const currentState = (await get(`/api/boards/${boardId}`, userA)).state;
        const vv = { ...currentState.versionVector };
        const lp = currentState.lamportClock;
        const cardIds = [];
        const orderKeys = [];
        for (let i = 0; i < 5; i++) {
            const cid = `card_seq_${i}_${Date.now()}`;
            cardIds.push(cid);
            const res = await submitOp(sockA, {
                id: `op_seq_${i}_${Date.now()}`, type: 'CREATE_CARD', boardId, userId: 'userA',
                timestamp: Date.now(), lamport: lp + i + 1,
                versionVector: { ...vv },
                payload: { cardId: cid, columnId: col1, title: `Card ${i}`, afterCardId: null }
            });
            assert(res.ok === true, `Insert card ${i} at col1 top`);
            if (res.ok)
                orderKeys.push(res.appliedOp.payload.orderKey);
        }
        const uniqueOrderKeys = new Set(orderKeys);
        assert(uniqueOrderKeys.size === orderKeys.length, `All ${orderKeys.length} orderKeys are unique`);
        const finalState = (await get(`/api/boards/${boardId}`, userA)).state;
        const col1Cards = finalState.cards
            .filter((c) => c.columnId === col1 && cardIds.includes(c.id))
            .sort((a, b) => a.orderKey < b.orderKey ? -1 : 1);
        const finalOrderKeys = col1Cards.map((c) => c.orderKey);
        const uniqueFinal = new Set(finalOrderKeys);
        assert(uniqueFinal.size === finalOrderKeys.length, 'Final orderKeys still unique after fetch');
        let sorted = true;
        for (let i = 1; i < finalOrderKeys.length; i++) {
            if (finalOrderKeys[i] <= finalOrderKeys[i - 1]) {
                sorted = false;
                break;
            }
        }
        assert(sorted, 'Final orderKeys are strictly monotonically increasing');
        sockA.disconnect();
    }
    console.log('\n--- Test 3: Delete column + undo restores all cards with fields ---');
    {
        const sockA = await createSocket(userA);
        await joinBoard(sockA, boardId);
        await wait(200);
        const currentState = (await get(`/api/boards/${boardId}`, userA)).state;
        const vv = { ...currentState.versionVector };
        const lp = currentState.lamportClock;
        const newColId = `col_deltest_${Date.now()}`;
        await submitOp(sockA, {
            id: `op_col_${Date.now()}`, type: 'CREATE_COLUMN', boardId, userId: 'userA',
            timestamp: Date.now(), lamport: lp + 1, versionVector: { ...vv },
            payload: { columnId: newColId, title: 'To Delete', afterColumnId: null }
        });
        const card1Id = `card_del1_${Date.now()}`;
        const card2Id = `card_del2_${Date.now()}`;
        await submitOp(sockA, {
            id: `op_c1_${Date.now()}`, type: 'CREATE_CARD', boardId, userId: 'userA',
            timestamp: Date.now(), lamport: lp + 2, versionVector: { ...vv },
            payload: {
                cardId: card1Id, columnId: newColId, title: 'Card A',
                description: 'Desc A', labels: ['bug'], dueDate: 1700000000000,
                assignees: ['userB'], afterCardId: null
            }
        });
        await submitOp(sockA, {
            id: `op_c2_${Date.now()}`, type: 'CREATE_CARD', boardId, userId: 'userA',
            timestamp: Date.now(), lamport: lp + 3, versionVector: { ...vv },
            payload: { cardId: card2Id, columnId: newColId, title: 'Card B', afterCardId: card1Id }
        });
        await submitOp(sockA, {
            id: `op_delcol_${Date.now()}`, type: 'DELETE_COLUMN', boardId, userId: 'userA',
            timestamp: Date.now(), lamport: lp + 4, versionVector: { ...vv },
            payload: { columnId: newColId, columnSnapshot: {}, affectedCards: [] }
        });
        const stateAfterDelete = (await get(`/api/boards/${boardId}`, userA)).state;
        assert(!stateAfterDelete.columns.find((c) => c.id === newColId), 'Column deleted');
        assert(!stateAfterDelete.cards.find((c) => c.id === card1Id), 'Card1 gone after delete');
        const undoRes = await post(`/api/boards/${boardId}/undo`, {}, userA);
        assert(undoRes.ok === true, 'Undo succeeded');
        const stateAfterUndo = (await get(`/api/boards/${boardId}`, userA)).state;
        assert(!!stateAfterUndo.columns.find((c) => c.id === newColId), 'Column restored');
        const restoredCard1 = stateAfterUndo.cards.find((c) => c.id === card1Id);
        assert(!!restoredCard1, 'Card1 restored');
        assert(restoredCard1.title === 'Card A', 'Card1 title preserved');
        assert(restoredCard1.description === 'Desc A', 'Card1 description preserved');
        assert(restoredCard1.labels && restoredCard1.labels[0] === 'bug', 'Card1 labels preserved');
        assert(restoredCard1.dueDate === 1700000000000, 'Card1 dueDate preserved');
        assert(restoredCard1.assignees && restoredCard1.assignees[0] === 'userB', 'Card1 assignees preserved');
        assert(restoredCard1.columnId === newColId, 'Card1 in restored column');
        const restoredCard2 = stateAfterUndo.cards.find((c) => c.id === card2Id);
        assert(!!restoredCard2, 'Card2 restored');
        assert(restoredCard2.title === 'Card B', 'Card2 title preserved');
        sockA.disconnect();
    }
    console.log('\n--- Test 4: Offline reconnect with pending ops (3-list sync) ---');
    {
        const sockA = await createSocket(userA);
        const sockB = await createSocket(userB);
        await joinBoard(sockA, boardId);
        await joinBoard(sockB, boardId);
        await wait(200);
        const currentState = (await get(`/api/boards/${boardId}`, userA)).state;
        const vv = { ...currentState.versionVector };
        const lp = currentState.lamportClock;
        const remoteCardId = `card_remote_${Date.now()}`;
        await submitOp(sockB, {
            id: `op_remote_${Date.now()}`, type: 'CREATE_CARD', boardId, userId: 'userB',
            timestamp: Date.now(), lamport: lp + 1, versionVector: { ...vv },
            payload: { cardId: remoteCardId, columnId: col2, title: 'Remote Card', afterCardId: null }
        });
        sockA.disconnect();
        await wait(200);
        const stateForMove = (await get(`/api/boards/${boardId}`, userB)).state;
        const moveCardId = stateForMove?.cards?.[0]?.id;
        if (moveCardId) {
            await submitOp(sockB, {
                id: `op_bmove_${Date.now()}`, type: 'MOVE_CARD', boardId, userId: 'userB',
                timestamp: Date.now(), lamport: stateForMove.lamportClock + 1,
                versionVector: { ...stateForMove.versionVector },
                payload: { cardId: moveCardId, fromColumnId: col1, toColumnId: col2, afterCardId: null }
            });
        }
        await wait(100);
        const localPendingOp = {
            id: `op_local_${Date.now()}`, type: 'MOVE_CARD', boardId, userId: 'userA',
            timestamp: Date.now(), lamport: lp + 2, versionVector: { ...vv },
            clientOpId: `client_local_${Date.now()}`,
            payload: { cardId: remoteCardId, fromColumnId: col2, toColumnId: col3, afterCardId: null }
        };
        const sockA2 = await createSocket(userA);
        const syncResult = await joinBoard(sockA2, boardId, vv, [localPendingOp]);
        assert(syncResult.ok === true, 'Reconnect sync succeeded');
        assert(Array.isArray(syncResult.opsToApply), 'opsToApply is array (remote ops)');
        assert(Array.isArray(syncResult.acceptedOps), 'acceptedOps is array (local accepted)');
        assert(Array.isArray(syncResult.rejectedOps), 'rejectedOps is array (local rejected)');
        const totalRemote = syncResult.opsToApply.length;
        const totalAccepted = syncResult.acceptedOps.length;
        const totalRejected = syncResult.rejectedOps.length;
        const totalLocal = totalAccepted + totalRejected;
        assert(totalLocal === 1, `Exactly 1 local op resolved (accepted=${totalAccepted} + rejected=${totalRejected})`);
        const remoteOpIds = new Set(syncResult.opsToApply.map((op) => op.id));
        const acceptedOpIds = new Set(syncResult.acceptedOps.map((a) => a.opId));
        const rejectedOpIds = new Set(syncResult.rejectedOps.map((r) => r.opId));
        let overlapRemoteAccepted = 0;
        for (const id of acceptedOpIds)
            if (remoteOpIds.has(id))
                overlapRemoteAccepted++;
        assert(overlapRemoteAccepted === 0, 'No overlap between opsToApply and acceptedOps');
        const allRemoteAreOtherUsers = syncResult.opsToApply.every((op) => op.userId !== 'userA');
        assert(allRemoteAreOtherUsers, 'All opsToApply are from other users (not current user)');
        if (totalRejected > 0) {
            const rej = syncResult.rejectedOps[0];
            assert(!!rej.reason, `Rejected has reason: ${rej.reason}`);
            assert(!!rej.clientOpId, 'Rejected has clientOpId');
            assert(rej.code === 'OPERATION_REJECTED', 'Rejected has code=OPERATION_REJECTED');
        }
        console.log(`  📊 Sync breakdown: remote=${totalRemote}, accepted=${totalAccepted}, rejected=${totalRejected}`);
        sockA2.disconnect();
        sockB.disconnect();
    }
    console.log('\n--- Test 5: Concurrent move runs N times → always exactly one winner ---');
    {
        let runResults = [];
        for (let run = 0; run < 5; run++) {
            const testCardId = `card_stress_${run}_${Date.now()}`;
            const tempBoard = (await post('/api/boards', { title: `Stress ${run}` }, userA)).board;
            const tbId = tempBoard.id;
            const tbState = (await get(`/api/boards/${tbId}`, userA)).state;
            const tbCols = tbState.columns;
            const c1 = tbCols[0].id;
            const c2 = tbCols[1].id;
            const c3 = tbCols[2].id;
            const sA = await createSocket(userA);
            const sB = await createSocket(userB);
            await joinBoard(sA, tbId);
            await joinBoard(sB, tbId);
            await wait(100);
            const vv0 = { ...(await get(`/api/boards/${tbId}`, userA)).state.versionVector };
            const lp0 = (await get(`/api/boards/${tbId}`, userA)).state.lamportClock;
            await submitOp(sA, {
                id: `op_sc_${run}`, type: 'CREATE_CARD', boardId: tbId, userId: 'userA',
                timestamp: Date.now(), lamport: lp0 + 1, versionVector: { ...vv0 },
                payload: { cardId: testCardId, columnId: c1, title: `Stress ${run}`, afterCardId: null }
            });
            await wait(50);
            const vvAfter = { ...(await get(`/api/boards/${tbId}`, userA)).state.versionVector };
            const lpAfter = (await get(`/api/boards/${tbId}`, userA)).state.lamportClock;
            const mA = await submitOp(sA, {
                id: `op_sma_${run}`, type: 'MOVE_CARD', boardId: tbId, userId: 'userA',
                timestamp: Date.now(), lamport: lpAfter + 1, versionVector: { ...vvAfter },
                payload: { cardId: testCardId, fromColumnId: c1, toColumnId: c2, afterCardId: null }
            });
            const mB = await submitOp(sB, {
                id: `op_smb_${run}`, type: 'MOVE_CARD', boardId: tbId, userId: 'userB',
                timestamp: Date.now(), lamport: lpAfter + 1, versionVector: { ...vvAfter },
                payload: { cardId: testCardId, fromColumnId: c1, toColumnId: c3, afterCardId: null }
            });
            const finalS = (await get(`/api/boards/${tbId}`, userA)).state;
            const finalCard = finalS.cards.find((c) => c.id === testCardId);
            const winnerCol = finalCard?.columnId ?? 'unknown';
            const exactlyOne = (mA.ok === true) !== (mB.ok === true);
            runResults.push({ winnerCol, consistent: exactlyOne });
            sA.disconnect();
            sB.disconnect();
        }
        const allConsistent = runResults.every(r => r.consistent);
        assert(allConsistent, 'All 5 runs: exactly one winner each time');
        const winnerCols = runResults.map(r => r.winnerCol);
        console.log(`  📊 Winner columns across 5 runs: ${winnerCols.join(', ')}`);
        const allInTarget = winnerCols.every(c => c !== 'unknown');
        assert(allInTarget, 'All winners in valid target columns');
    }
    console.log('\n--- Test 6: Audit query API (filter by user/type/status) ---');
    {
        const auditAll = await get(`/api/boards/${boardId}/audit?includeRejected=true`, userA);
        assert(Array.isArray(auditAll.items), 'Audit returns items array');
        assert(typeof auditAll.total === 'number', 'Audit returns total count');
        assert(auditAll.items.length > 0, 'Audit has at least one record');
        const auditUserA = await get(`/api/boards/${boardId}/audit?userId=userA&includeRejected=true`, userA);
        const allUserA = auditUserA.items.every((op) => op.userId === 'userA');
        assert(allUserA, 'Filter by userId works correctly');
        const auditCreateCard = await get(`/api/boards/${boardId}/audit?opType=CREATE_CARD`, userA);
        const allCreate = auditCreateCard.items.every((op) => op.type === 'CREATE_CARD');
        assert(allCreate, 'Filter by opType works correctly');
        const auditRejected = await get(`/api/boards/${boardId}/audit?includeRejected=true&opType=MOVE_CARD`, userA);
        const hasRejected = auditRejected.items.some((op) => op.status === 'rejected');
        assert(hasRejected, 'Audit includes rejected operations when includeRejected=true');
        const auditNoRejected = await get(`/api/boards/${boardId}/audit?opType=MOVE_CARD`, userA);
        const onlyApplied = auditNoRejected.items.every((op) => op.status === 'applied');
        assert(onlyApplied, 'By default audit excludes rejected operations');
        const rejectedOp = auditRejected.items.find((op) => op.status === 'rejected');
        if (rejectedOp) {
            assert(!!rejectedOp.rejectionReason, 'Rejected op has rejectionReason');
            assert(!!rejectedOp.conflictResolution, 'Rejected op has conflictResolution');
            assert(rejectedOp.conflictResolution.strategy === 'FIRST_WINS' || rejectedOp.conflictResolution.strategy === 'REJECT', 'Conflict resolution strategy is FIRST_WINS');
        }
        const auditPaged = await get(`/api/boards/${boardId}/audit?limit=3&offset=0`, userA);
        assert(auditPaged.items.length <= 3, 'Pagination limit works');
        assert(auditPaged.limit === 3, 'Response includes limit');
        assert(auditPaged.offset === 0, 'Response includes offset');
        console.log(`  📊 Audit records: total=${auditAll.total}, userA=${auditUserA.items.length}, CREATE_CARD=${auditCreateCard.items.length}`);
    }
    console.log('\n--- Test 7: Undo/redo operations in audit with bidirectional links ---');
    {
        const sock = await createSocket(userA);
        await joinBoard(sock, boardId);
        await wait(200);
        const preState = (await get(`/api/boards/${boardId}`, userA)).state;
        const colId = preState.columns[0].id;
        const cardId = `card_undo_${Date.now()}`;
        const createRes = await submitOp(sock, {
            id: `op_undotest_create_${Date.now()}`, type: 'CREATE_CARD', boardId, userId: 'userA',
            timestamp: Date.now(), lamport: preState.lamportClock + 1,
            versionVector: { ...preState.versionVector },
            payload: { cardId, columnId: colId, title: 'Undo Test Card', description: 'test desc', afterCardId: null, labels: ['test'], assignees: ['userA'] }
        });
        assert(createRes.ok === true, 'Create card for undo test');
        const createOpId = createRes.appliedOp.id;
        const undoRes = await new Promise((resolve) => {
            sock.emit('board:undo', { boardId }, (ack) => resolve(ack));
        });
        assert(undoRes.ok === true, 'Undo succeeded');
        assert(!!undoRes.op, 'Undo returns op');
        const undoOpId = undoRes.op.id;
        const auditAfterUndo = await get(`/api/boards/${boardId}/audit?includeRejected=true&limit=50`, userA);
        const createOpInAudit = auditAfterUndo.items.find((op) => op.id === createOpId);
        const undoOpInAudit = auditAfterUndo.items.find((op) => op.id === undoOpId);
        assert(!!createOpInAudit, 'Original create op found in audit');
        assert(!!undoOpInAudit, 'Undo (delete) op found in audit');
        assert(!!undoOpInAudit.compensatesOpId, 'Undo op has compensatesOpId');
        assert(undoOpInAudit.compensatesOpId === createOpId, 'Undo compensates the original create op');
        assert(!!createOpInAudit.undoneByOpId, 'Original op has undoneByOpId');
        assert(createOpInAudit.undoneByOpId === undoOpId, 'Original op.undoneByOpId links to undo op');
        const redoRes = await new Promise((resolve) => {
            sock.emit('board:redo', { boardId }, (ack) => resolve(ack));
        });
        assert(redoRes.ok === true, 'Redo succeeded');
        const redoOpId = redoRes.op.id;
        const auditAfterRedo = await get(`/api/boards/${boardId}/audit?includeRejected=true&limit=50`, userA);
        const redoOpInAudit = auditAfterRedo.items.find((op) => op.id === redoOpId);
        const createOpAfterRedo = auditAfterRedo.items.find((op) => op.id === createOpId);
        assert(!!redoOpInAudit, 'Redo op found in audit');
        assert(redoOpInAudit.compensatesOpId === createOpId, 'Redo op has compensatesOpId pointing to original');
        assert(!!createOpAfterRedo.redoneByOpId, 'Original op has redoneByOpId after redo');
        assert(createOpAfterRedo.redoneByOpId === redoOpId, 'Original op.redoneByOpId links to redo op');
        sock.disconnect();
        console.log(`  📊 Undo/redo audit: createOp=${createOpId}, undoOp=${undoOpId}, redoOp=${redoOpId}`);
    }
    console.log('\n' + '='.repeat(60));
    console.log(`\n🏁 Results: ${passed} passed, ${failed} failed\n`);
    process.exit(failed > 0 ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
