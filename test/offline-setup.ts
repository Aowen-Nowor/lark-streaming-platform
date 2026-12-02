import { Socket } from "node:net";

// A missing test injection must fail locally, never contact Feishu or another host.
// Plain assignments deliberately survive per-test vi.restoreAllMocks(). SDK tests
// replace WS startup; transport tests supply fetch; JSON-RPC uses inherited stdio.
globalThis.fetch = async () => { throw new Error("offline_test: inject fetch instead of using the network"); };
Socket.prototype.connect = function () { throw new Error("offline_test: socket connections are disabled"); };
