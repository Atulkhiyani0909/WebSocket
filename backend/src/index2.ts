import express, { type Request, type Response } from "express";
import { WebSocketServer, WebSocket } from 'ws';
import { createServer } from 'http';
import url from 'url';
import cors from 'cors'

const app = express();

app.use(cors({
    origin:'*'
}));

// ==========================================
// 1. GLOBAL STATE
// ==========================================

// Queue of users waiting for a match
const users_Queue: string[] = []; 

// History of who matched with whom: Map<UserID, Array<OpponentIDs>>
const userMatchHistory = new Map<string, string[]>();

// Storage for matches that happened while a user was waiting
// Key: UserID (the one who was waiting), Value: Match Details
const pendingMatches = new Map<string, { roomID: string, opponent: string }>();

// Room Database
interface User {
    id: string;
    socket?: WebSocket | undefined; 
}
interface RoomStructure {
    id: string;
    users: User[];
}
const roomMap = new Map<string, RoomStructure>();

// ==========================================
// 2. SERVER SETUP
// ==========================================
const server = createServer(app);
const wss = new WebSocketServer({ server });

// ==========================================
// 3. HELPER FUNCTIONS
// ==========================================

// Fisher-Yates Shuffle to randomize queue
function shuffleArray(array:  any ) {
    for (let i = array.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [array[i], array[j]] = [array[j], array[i]];
    }
}

// Check if two users have met before
function haveMet(user1: string, user2: string): boolean {
    const history1 = userMatchHistory.get(user1) || [];
    return history1.includes(user2);
}

// Try to find a valid opponent for 'myUserID'
function findMatch(myUserID: string): string | null {
    // 1. Shuffle queue first to prevent "sniping"
    shuffleArray(users_Queue);

    // 2. Iterate through queue to find a valid match
    for (let i = 0; i < users_Queue.length; i++) {
        const potentialOpponent : any  = users_Queue[i];

        // Don't match with self
        if (potentialOpponent === myUserID) continue;

        // CHECK HISTORY: Have they met?
        if (!haveMet(myUserID, potentialOpponent)) {
            // FOUND ONE! Remove them from the queue
            users_Queue.splice(i, 1); 
            return potentialOpponent;
        }
    }
    return null;
}

// ==========================================
// 4. API ROUTES
// ==========================================

// [ROUTE 1] The "Find Match" / "Swap" Button
// User calls this when they want to enter the pool
app.get('/find-match/:userID', (req: Request, res: Response) => {
    const { userID } : any = req.params;

    // A. Cleanup: If user was already in queue, remove them (reset)
    const existingIndex = users_Queue.indexOf(userID);
    if (existingIndex > -1) users_Queue.splice(existingIndex, 1);

    // B. Cleanup: Remove any old pending matches
    pendingMatches.delete(userID);

    // C. Try to find a match immediately
    const opponentID = findMatch(userID);

    if (opponentID) {
        // --- MATCH FOUND ---
        const roomID = `room_${Date.now()}_${Math.floor(Math.random()*1000)}`;

        // 1. Update History for BOTH
        if (!userMatchHistory.has(userID)) userMatchHistory.set(userID, []);
        if (!userMatchHistory.has(opponentID)) userMatchHistory.set(opponentID, []);
        userMatchHistory.get(userID)?.push(opponentID);
        userMatchHistory.get(opponentID)?.push(userID);

        // 2. Notify the PASSIVE user (the one who was in the queue)
        // We store this so when opponentID polls '/status', they see it
        pendingMatches.set(opponentID, { roomID, opponent: userID });

        // 3. Notify the ACTIVE user (the one who called this route)
        return res.json({ 
            status: "matched", 
            roomID, 
            opponent: opponentID 
        });

    } else {
        // --- NO MATCH FOUND ---
        // Add to queue and wait
        users_Queue.push(userID);
        console.log(`User ${userID} added to queue. Current Queue:`, users_Queue);

        return res.json({ 
            status: "waiting", 
            message: "Added to queue. Poll /status to check for updates." 
        });
    }
});

// [ROUTE 2] The Polling Endpoint
// The user waiting in the queue calls this every 1-2 seconds
app.get('/status/:userID', (req: Request, res: Response) => {
    const { userID } : any = req.params;

    if (pendingMatches.has(userID)) {
        const matchData = pendingMatches.get(userID);
        pendingMatches.delete(userID); // Clear after delivering
        return res.json({ status: "matched", ...matchData });
    }

    // Check if they are still in queue
    if (users_Queue.includes(userID)) {
        return res.json({ status: "waiting" });
    }

    return res.json({ status: "idle", message: "User not in queue" });
});

// [ROUTE 3] Room Registration (Ticket Counter)
app.get('/room/:roomID/:userID', (req: Request, res: Response) => {
    const { roomID, userID }  : any= req.params;

    if (!roomMap.has(roomID)) {
        roomMap.set(roomID, { id: roomID, users: [] });
    }

    const room = roomMap.get(roomID)!;
    const existingUser = room.users.find(u => u.id === userID);
    
    if (!existingUser) {
        // Only allow 2 people per room
        if (room.users.length >= 2) {
             return res.status(403).json({ error: "Room is full" });
        }
        room.users.push({ id: userID });
    }

    res.json({ message: "Registered. Connect via WebSocket." });
});

// ==========================================
// 5. WEBSOCKET LOGIC
// ==========================================
wss.on('connection', function connection(ws: WebSocket, req) {
    const parameters = url.parse(req.url || "", true).query;
    const roomID = parameters.roomID as string;
    const userID = parameters.userID as string;

    const room = roomMap.get(roomID);
    const user = room?.users.find(u => u.id === userID);

    if (!room || !user) {
        console.log("REJECTED: Unregistered user.");
        ws.close();
        return;
    }

    // --- FIX: Prevent Double Connections ---
    if (user.socket && user.socket.readyState === WebSocket.OPEN) {
        console.log(`REJECTED: User ${userID} already active.`);
        ws.send(JSON.stringify({ error: "Already connected" }));
        ws.close();
        return;
    }

    // Register Socket
    user.socket = ws;
    console.log(`WS: User ${userID} joined Room ${roomID}`);

    ws.on('message', (data) => {
        const message = data.toString();
        // Broadcast to neighbor
        room.users.forEach((member) => {
            if (member.socket && member.socket.readyState === WebSocket.OPEN) {
                if (member.id !== userID) {
                    member.socket.send(JSON.stringify({
                        sender: userID,
                        text: message
                    }));
                }
            }
        });
    });

    ws.on('close', () => {
        // Safety check: Only clear if it's the SAME socket
        if (user.socket === ws) {
            console.log(`User ${userID} disconnected`);
            user.socket = undefined;
            
            // Optional: Cleanup room if empty? 
            // For now, we leave the room structure in memory
        }
    });
});

server.listen(3000, () => {
    console.log('Server started on port 3000');
});