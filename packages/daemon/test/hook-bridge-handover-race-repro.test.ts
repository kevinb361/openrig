// Reproduction, not a fix: a handover successor's hook-bridge waiter at SessionStart. The successor runs with a reserved
// occupant generation whose tenure is minted only when the handover commits (seat-handover-service: reserve, launch, then
// registerClaimedSession). Until then the waiter routes answer it exactly as they answer a replaced occupant (409
// hook_bridge_stale_occupant, stop), and the waiter script exits 0 after one arm call, so the successor's first turn runs
// without the bridge. Once the handover commits, the same generation arms. Every assertion here describes main as it is.
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { ActivityGrantStore } from "../src/domain/activity-grants.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { HookBridge } from "../src/domain/hook-bridge.js";
import { hookBridgeRoutes } from "../src/routes/hook-bridge.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";

const require = createRequire(import.meta.url);
const script = require("../assets/claude-hook-bridge.cjs") as {
  waiter(opts: { hookEvent: string; out: { write(s: string, done?: (err?: Error | null) => void): unknown }; deps: Record<string, unknown> }): Promise<number>;
};

const SEAT = "dev-impl@team", INSTALL_TOKEN = "install-token", BASE_URL = "http://127.0.0.1:1";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

/** The route harness of hook-bridge-routes.test.ts: the real router over an in-memory database, one opted-in seat. */
function fixture() {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  cleanups.push(() => db.close());
  const rigs = new RigRepository(db);
  const rig = rigs.createRig("team");
  const seat = rigs.addNode(rig.id, "dev.impl", { runtime: "claude-code" });
  const sessions = new SessionRegistry(db);
  const occupy = (kind?: "handover", reserved?: string) => {
    const session = sessions.registerSession(seat.id, SEAT, kind, reserved);
    sessions.updateStatus(session.id, "running");
  };
  occupy();
  const store = new AgentActivityStore({ db, eventBus: new EventBus(db),
    resolveOccupantGeneration: (id) => sessions.currentOccupantTenure(id)?.generationUuid ?? null,
    isRegisteredOccupantGeneration: (id, generation) => sessions.isOccupantGenerationRegistered(id, generation) });
  const guard = new SeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name), async () => {});
  const bridge = new HookBridge(db, { lease: (id, fn) => guard.exclusive(id, fn) });
  bridge.setPreference(seat.id, true, "human@team", "on");
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("agentActivityStore" as never, store as never);
    c.set("activityHookToken" as never, INSTALL_TOKEN as never);
    c.set("sessionRegistry" as never, sessions as never);
    c.set("tmuxAdapter" as never, { deliveryGuard: guard } as never);
    c.set("hookBridge" as never, bridge as never);
    await next();
  });
  app.route("/api/hook-bridge", hookBridgeRoutes);
  const grants = new ActivityGrantStore(db);
  const generation = () => sessions.currentOccupantTenure(seat.id)!.generationUuid;
  async function post(route: string, token: string, body: Record<string, unknown>) {
    const res = await app.request(`/api/hook-bridge/${route}`, { method: "POST",
      headers: { authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  }
  /** The waiter script's fetch, answered by this router; records each route and status. */
  function wire() {
    const calls: Array<{ route: string; status: number; body: Record<string, unknown> }> = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      const res = await app.request(url, init);
      const json = await res.json() as Record<string, unknown>;
      calls.push({ route: url.split("/api/hook-bridge/")[1]!, status: res.status, body: json });
      return { status: res.status, json: async () => json };
    };
    return { calls, fetchImpl };
  }
  /** The handover's commit: the successor's session registered with its reserved generation, which mints its tenure. */
  const commitHandover = (reserved: string) => occupy("handover", reserved);
  return { seat, sessions, bridge, grants, generation, post, wire, commitHandover };
}

const waiterEnv = (nodeId: string, generation: string, token = INSTALL_TOKEN) => ({ OPENRIG_URL: BASE_URL, OPENRIG_ACTIVITY_HOOK_TOKEN: token,
  OPENRIG_SESSION_NAME: SEAT, OPENRIG_NODE_ID: nodeId, OPENRIG_OCCUPANT_GENERATION: generation });
const silentOut = () => { const out = { text: "", write: (s: string, done?: (err?: Error | null) => void) => { out.text += s; done?.(); return true; } }; return out; };

describe("repro: a handover successor's hook-bridge waiter before the handover commits", () => {
  it("answers the successor's reserved generation exactly as it answers a replaced occupant, then arms it after commit", async () => {
    const f = fixture();
    const predecessor = f.generation();
    const successor = f.sessions.reserveOccupantGeneration()!;
    expect(f.sessions.isOccupantGenerationRegistered(f.seat.id, successor)).toBe(false);

    const early = await f.post("arm", INSTALL_TOKEN, { sessionName: SEAT, nodeId: f.seat.id, generation: successor, hookEvent: "SessionStart" });
    expect(early).toMatchObject({ status: 409, body: { ok: false, code: "hook_bridge_stale_occupant", stop: true } });
    const earlyTurn = await f.post("turn", INSTALL_TOKEN, { sessionName: SEAT, nodeId: f.seat.id, generation: successor });
    expect(earlyTurn).toMatchObject({ status: 409, body: { code: "hook_bridge_stale_occupant", stop: true } });

    f.commitHandover(successor);
    expect(f.generation()).toBe(successor);
    const replaced = await f.post("arm", INSTALL_TOKEN, { sessionName: SEAT, nodeId: f.seat.id, generation: predecessor, hookEvent: "Stop" });
    expect(f.sessions.isOccupantGenerationRegistered(f.seat.id, predecessor)).toBe(true);
    // The two cases the ledger tells apart (registered and replaced, versus reserved and not yet committed) get one answer.
    expect(replaced).toEqual(early);

    const afterCommit = await f.post("arm", INSTALL_TOKEN, { sessionName: SEAT, nodeId: f.seat.id, generation: successor, hookEvent: "Stop" });
    expect(afterCommit).toMatchObject({ status: 200, body: { ok: true, armId: expect.any(String) } });
  });

  it("with the successor's own grant, answers activity_grant_pending: no stop, but no retry hint either", async () => {
    const f = fixture();
    const successor = f.sessions.reserveOccupantGeneration()!;
    const grant = f.grants.issue({ nodeId: f.seat.id, generation: successor, issuedBy: "launch" });
    const early = await f.post("arm", grant.token, { sessionName: SEAT, hookEvent: "SessionStart" });
    expect(early).toMatchObject({ status: 409, body: { ok: false, code: "activity_grant_pending" } });
    expect(early.body.stop).toBeUndefined();
    expect(early.body.retryAfterMs).toBeUndefined();
  });

  it("the waiter script, against this router at SessionStart, exits 0 after one arm call; after commit it arms", async () => {
    const f = fixture();
    const successor = f.sessions.reserveOccupantGeneration()!;
    const grant = f.grants.issue({ nodeId: f.seat.id, generation: successor, issuedBy: "launch" });
    for (const token of [INSTALL_TOKEN, grant.token]) {
      const w = f.wire();
      const out = silentOut();
      const code = await script.waiter({ hookEvent: "SessionStart", out, deps: { fetchImpl: w.fetchImpl, env: waiterEnv(f.seat.id, successor, token), sleep: async () => {} } });
      expect(code).toBe(0);
      expect(w.calls.map((c) => `${c.route} ${c.status}`)).toEqual(["arm 409"]);
      expect(out.text).toBe("");
    }

    f.commitHandover(successor);
    const w = f.wire();
    let ticks = 0;
    // The first clock read sets the waiter's deadline; every later read is past it, so it reports expiry at once.
    const now = () => (ticks++ === 0 ? 0 : Number.MAX_SAFE_INTEGER);
    const code = await script.waiter({ hookEvent: "Stop", out: silentOut(), deps: { fetchImpl: w.fetchImpl, env: waiterEnv(f.seat.id, successor), sleep: async () => {}, now } });
    expect(code).toBe(0);
    expect(w.calls.map((c) => `${c.route} ${c.status}`)).toEqual(["arm 200", "expired 200"]);
  });
});
