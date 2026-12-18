import { MAX_MESSAGE_LENGTH, ProtocolError } from "../core/protocol.ts";
import { controllerCommand, parseSocketEnvelope, punishmentDuration, socketEnvelope, type SocketEnvelope } from "../core/socket-v2.ts";
import type { Env } from "../types";

type Role = "controller" | "app";
interface Peer { id: string; role: Role; socket: WebSocket; partnerId?: string; requestedControllerId?: string }

const encode = (value: SocketEnvelope) => JSON.stringify(value);

export class SocketV2DurableObject implements DurableObject {
  private readonly peers = new Map<string, Peer>();
  private readonly pulseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly env: Env;

  constructor(_ctx: DurableObjectState, env: Env) {
    this.env = env;
  }

  private send(peer: Peer | undefined, value: SocketEnvelope) { if (peer) peer.socket.send(encode(value)); }
  private error(peer: Peer, code: string) { this.send(peer, socketEnvelope("error", peer.role === "controller" ? peer.id : peer.partnerId ?? "", peer.role === "app" ? peer.id : peer.partnerId ?? "", code)); }
  private partner(peer: Peer) { return peer.partnerId ? this.peers.get(peer.partnerId) : undefined; }
  private ids(peer: Peer) {
    const partner = this.partner(peer);
    return { clientId: peer.role === "controller" ? peer.id : partner?.id ?? "", targetId: peer.role === "app" ? peer.id : partner?.id ?? "" };
  }
  private heartbeat(peer: Peer) {
    const interval = Math.max(1000, Number(this.env.HEARTBEAT_INTERVAL) || 60_000);
    setTimeout(() => {
      if (!this.peers.has(peer.id)) return;
      const { clientId, targetId } = this.ids(peer);
      this.send(peer, socketEnvelope("heartbeat", clientId, targetId, "200"));
      this.heartbeat(peer);
    }, interval);
  }

  private bind(app: Peer, input: SocketEnvelope) {
    const controller = this.peers.get(input.clientId);
    if (!controller || controller.role !== "controller" || controller.id !== app.requestedControllerId) return this.error(app, "401");
    if (input.targetId !== app.id) return this.error(app, "402");
    if (controller.partnerId && controller.partnerId !== app.id) return this.send(app, socketEnvelope("bind", controller.id, app.id, "400"));
    if (app.partnerId && app.partnerId !== controller.id) return this.send(app, socketEnvelope("bind", controller.id, app.id, "400"));
    controller.partnerId = app.id;
    app.partnerId = controller.id;
    const success = socketEnvelope("bind", controller.id, app.id, "200");
    this.send(controller, success);
    this.send(app, success);
  }

  private validatePair(sender: Peer, input: SocketEnvelope): Peer | undefined {
    const recipient = this.partner(sender);
    const clientId = sender.role === "controller" ? sender.id : recipient?.id;
    const targetId = sender.role === "app" ? sender.id : recipient?.id;
    if (!recipient || input.clientId !== clientId || input.targetId !== targetId) { this.error(sender, "402"); return undefined; }
    return recipient;
  }

  private cancelPulse(controllerId: string, channel: string) {
    const key = `${controllerId}:${channel}`;
    const timer = this.pulseTimers.get(key);
    if (timer !== undefined) clearTimeout(timer);
    this.pulseTimers.delete(key);
  }

  private repeatPulse(controller: Peer, app: Peer, message: SocketEnvelope, seconds: number) {
    const channel = message.message.startsWith("pulse-A:") ? "A" : "B";
    const key = `${controller.id}:${channel}`;
    this.cancelPulse(controller.id, channel);
    const interval = Math.max(100, Number(this.env.SOCKET_PULSE_INTERVAL_MS) || 1000);
    const stopAt = Date.now() + seconds * 1000;
    const send = () => {
      this.pulseTimers.delete(key);
      if (this.partner(controller) !== app || this.partner(app) !== controller || Date.now() >= stopAt) return;
      this.send(app, message);
      this.pulseTimers.set(key, setTimeout(send, interval));
    };
    send();
  }

  private onMessage(peer: Peer, raw: string) {
    let input: SocketEnvelope;
    try { input = parseSocketEnvelope(raw); } catch (error) { return this.error(peer, error instanceof ProtocolError ? error.message : "403"); }
    if (peer.role === "app" && input.type === "bind") return this.bind(peer, input);
    const recipient = this.validatePair(peer, input);
    if (!recipient) return;
    if (peer.role === "app") return this.send(recipient, input);
    try {
      const command = controllerCommand(input);
      const output = socketEnvelope("msg", peer.id, recipient.id, command);
      if (encode(output).length > MAX_MESSAGE_LENGTH) return this.error(peer, "405");
      if (input.type === "clientMsg") this.repeatPulse(peer, recipient, output, punishmentDuration(input.time));
      else {
        if (command === "clear-1") this.cancelPulse(peer.id, "A");
        if (command === "clear-2") this.cancelPulse(peer.id, "B");
        this.send(recipient, output);
      }
    } catch (error) { this.error(peer, error instanceof ProtocolError ? error.message : "500"); }
  }

  private close(peer: Peer) {
    if (!this.peers.delete(peer.id)) return;
    const partner = this.partner(peer);
    const controllerId = peer.role === "controller" ? peer.id : partner?.id;
    if (controllerId) {
      this.cancelPulse(controllerId, "A");
      this.cancelPulse(controllerId, "B");
    }
    if (!partner) return;
    delete partner.partnerId;
    this.send(partner, socketEnvelope("break", partner.role === "controller" ? partner.id : peer.id, partner.role === "app" ? partner.id : peer.id, "209"));
  }

  private attach(server: WebSocket, clientId?: string) {
    server.accept();
    const role: Role = clientId ? "app" : "controller";
    const peer: Peer = { id: crypto.randomUUID(), role, socket: server, requestedControllerId: clientId };
    this.peers.set(peer.id, peer);
    this.heartbeat(peer);
    if (role === "controller") this.send(peer, socketEnvelope("bind", peer.id, "", "targetId"));
    else this.send(peer, socketEnvelope("bind", clientId ?? "", peer.id, "targetId"));
    server.addEventListener("message", (event) => { if (typeof event.data === "string") this.onMessage(peer, event.data); else this.error(peer, "403"); });
    server.addEventListener("close", () => this.close(peer));
    server.addEventListener("error", () => this.close(peer));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== "GET" || request.headers.get("upgrade")?.toLowerCase() !== "websocket") return Response.json({ error: "websocket_upgrade_required" }, { status: 426 });
    const pair = new WebSocketPair();
    this.attach(pair[1], url.searchParams.get("clientId") || undefined);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
}
