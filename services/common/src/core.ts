import { createRequire } from "node:module";
import * as path from "node:path";

/**
 * The Rust core's Node addon (core/hqchat-node): the protocol, the hqn/1
 * gateway and the client Engine, one implementation shared with the apps.
 * Loaded from `HQCHAT_NODE` (set by the Nix package), else from the build
 * that `core/hqchat-node/build.sh` leaves in the source tree.
 *
 * The types below mirror the Rust exports; test/unit/core-addon.test.ts
 * fails when either side has a name the other lacks.
 */

export interface HqcKeyPair {
  pk: Buffer;
  sk: Buffer;
}

export interface Encapsulation {
  ct: Buffer;
  ss: Buffer;
}

export interface ConnectProof {
  keyId: string;
  ts: number;
  nonce: Buffer;
  signature: Buffer;
}

/** The gateway's static keys, as its key file holds them. */
export interface GatewayKey {
  keyId: number;
  x25519: Buffer;
  hqcSeed: Buffer;
}

export interface GatewayPublicKey {
  keyId: number;
  x25519: Buffer;
  hqc: Buffer;
}

export interface HqnTransport {
  seal(data: Buffer): Buffer;
  /** Opens a chunk of the inbound stream; returns whatever whole frames held. */
  open(chunk: Buffer): Buffer;
  readonly handshakeHash: Buffer;
}

export interface HqnMessage2 {
  takeMessage(): Buffer;
  takeTransport(): HqnTransport;
}

export interface HqnGatewayHandshake {
  openMessage1(msg1: Buffer): Buffer;
  finishMessage1(secret: HqnSecret): Buffer;
  writeMessage2(payload: Buffer): HqnMessage2;
}

/** What a gateway allows an hqh/1 session. */
export interface HideLimits {
  /** The stream window, in bytes. */
  window: number;
  /** The largest answer a request may ask for, in bytes. */
  maxWant: number;
}

/** A request the gateway read and owes an answer. */
export interface HideRequest {
  /** The request's name: the number of the chunk that carried it. */
  name: bigint;
  /** The size of its answer, in bytes. */
  want: number;
  /** How long the answer may wait for stream bytes, in seconds. */
  hold: number;
}

/** The gateway's end of an hqh/1 session. A call that throws is a client that broke the protocol: the session ends. */
export interface HideGatewayEnd {
  readonly id: Buffer;
  /** Queues stream bytes from the broker. */
  send(bytes: Buffer): void;
  /** The stream bytes that arrived in order since the last call, for the broker. */
  take(): Buffer;
  /** Ends the session: the next answer with room for it says so. */
  close(reason: number): void;
  /** The reason the client gave for ending the session, once it has. */
  readonly closed: number | null;
  /** Requests read and not answered; 16 at most. */
  readonly inFlight: number;
  /** Stream bytes the client has not acknowledged. */
  readonly backlog: number;
  /** Stream bytes waiting for an answer to carry them. */
  readonly unsent: number;
  /** The opening's answer, exactly `want` bytes, once. */
  openingAnswer(want: number): Buffer;
  /** Reads a session request's body; null when it is not this session's to read. */
  request(body: Buffer): HideRequest | null;
  /** The answer to `request`, exactly the size it asked for. */
  answer(request: HideRequest): Buffer;
  /** The request named `name` went away before its answer was written. */
  dropped(name: bigint): void;
}

/**
 * Sorts the stream a hide session's requests bring: what the broker gets
 * now, and the client's own presence, which the gateway keeps back a while.
 */
export interface HidePresenceSplit {
  /**
   * The stream's next bytes, sorted. `presence` is the last presence publish
   * that ended in them, whole and at QoS 0; `aside` are the packets that
   * carry files, which are the gateway's own (`HideFiles`) and never the
   * broker's; `acks` are the acknowledgements of the presence publishes that
   * asked for one, for the client's stream.
   */
  push(bytes: Buffer): { now: Buffer; presence?: Buffer; aside: Buffer[]; acks: Buffer };
  /**
   * Whether what `now` gave so far ends between two packets: the only place
   * where the presence kept back may be written into the broker's stream.
   */
  readonly between: boolean;
}

/**
 * A step of a request the gateway makes for a client's file. A file is
 * never whole at the gateway: an upload's bytes go on as they come, and a
 * download is fetched a piece at a time.
 */
export type HideAsk =
  /** Open a PUT to `url` with exactly `headers`, for a body of `length` bytes; one of no byte ends here. */
  | { kind: "putOpen"; job: bigint; url: string; headers: string[][]; length: number }
  /** The body's next bytes; `last` ends it. */
  | { kind: "putData"; job: bigint; bytes: Buffer; last: boolean }
  /** Give the PUT up: its client wrote more than it said, and was told. */
  | { kind: "putStop"; job: bigint }
  /** Read `most` bytes of `url` from `from`. */
  | { kind: "get"; job: bigint; url: string; from: number; most: number };

/**
 * One hide session's files at the gateway: uploads passing through, pieces
 * asked of the media domain, pieces still to write into the client's
 * stream. It does no I/O: the gateway takes the step each `HideAsk` names
 * and says what came back.
 */
export interface HideFiles {
  /** One file packet out of the client's stream; `free` is the room left across all sessions. */
  take(packet: Buffer, free: number): HideAsk | null;
  /** The upload host's answer to a PUT, whenever it comes; status 0 when it gave none. */
  putDone(job: bigint, status: number): void;
  /** The media domain's answer to a `get`: its status, the whole file's length, the bytes asked for. */
  got(job: bigint, status: number, total: number, body: Buffer): void;
  /** Packets for the client's stream, `room` bytes of them at most. */
  fill(room: number): Buffer;
  /** Bytes of pieces this session keeps in memory or has asked for. */
  readonly held: number;
  /** Whether something waits to be written into the client's stream. */
  readonly pending: boolean;
  /** Bytes of pieces that came and are not written into the client's stream yet. */
  readonly fetched: number;
  /** Lets go of every piece that came and is not written yet; the client is told those downloads failed. */
  letGo(): void;
}

/** Follows a stream of MQTT packets to know when it stands between two. */
export interface HideEdge {
  push(bytes: Buffer): void;
  readonly whole: boolean;
  /** Whether the broker accepted the session: null until its answer to the CONNECT is whole. */
  readonly accepted: boolean | null;
}

/** One request of a hide session, as the sending rule decides it. */
export interface ShapeShot {
  /** When it leaves, in milliseconds from the opening. */
  at: number;
  /** The size of its body. */
  up: number;
  /** The size of the answer it asks for. */
  down: number;
}

/** Stream bytes written during a session on paper. */
export interface ShapeWrite {
  /** When, in milliseconds from the opening. */
  at: number;
  bytes: number;
  /** The person wrote it: it does not wait for the next burst. */
  urgent: boolean;
}

/** An opening the gateway accepted. */
export interface HideAccepted {
  /** The size of the opening's answer, in bytes. */
  readonly want: number;
  takeConnect(): Buffer;
  takeEnd(): HideGatewayEnd;
}

/** The gateway's reading of an opening, around the decapsulation. */
export interface HideAccepting {
  /** The KEM ciphertext to decapsulate, once. */
  ciphertext(): Buffer;
  finish(secret: HqnSecret, limits: HideLimits): HideAccepted;
}

/** A client's end of an hqh/1 session, for the checks that talk to the gateway. */
export interface HideClientEnd {
  readonly id: Buffer;
  send(bytes: Buffer): void;
  take(): Buffer;
  close(reason: number): void;
  readonly closed: number | null;
  readonly inFlight: number;
  readonly backlog: number;
  readonly unsent: number;
  /** A request of exactly `size` bytes, whose answer will be `want` bytes. */
  request(want: number, hold: number, size: number): { name: bigint; body: Buffer };
  /** The body that answered `name` with a 200; false when nothing in it opens. */
  answered(name: bigint, body: Buffer): boolean;
  failed(name: bigint): void;
}

/** A client's opening, between its request and the answer. */
export interface HideOpening {
  takeBody(): Buffer;
  finish(answer: Buffer): HideClientEnd;
}

/** A gateway key pair, derived once from its seeds (HQC keygen takes milliseconds). */
export interface GatewayKeyPair {
  readonly keyId: number;
  publicKey(): GatewayPublicKey;
  /** The key's fingerprint, as the apps' `hqnKeyPins` list it. */
  fingerprint(): string;
  /** Decapsulates on libuv's thread pool; the secret stays in the core. */
  decapsulate(ct: Buffer): Promise<HqnSecret>;
}

/** A decapsulated secret held by the core: a handle, never bytes. */
export interface HqnSecret {
  readonly __hqnSecret?: never;
}

export interface HqnGatewayHandshakeClass {
  new (key: GatewayKeyPair): HqnGatewayHandshake;
  /** The client's ephemeral key, for the replay cache, before any work. */
  ephemeralOf(msg1: Buffer): Buffer;
}

export interface EngineOptions {
  serverUrl: string;
  profileId: string;
  /** Directory the engine's sealed blobs live in. */
  dir: string;
  /** The device key from a previous run, 32 bytes. */
  deviceKey?: Buffer;
  /** Reach the broker over hqn/1 when the server offers it (default true); false keeps to WSS. */
  hqn?: boolean;
  /** Hide mode: reach the broker through the bodies of HTTPS requests and no other way (default false). */
  hide?: boolean;
}

/** What `importLegacy` did. */
export interface CoreImport {
  effects: CoreEffect[];
  /** Friends whose session could not be read: imported without one. */
  unreadable: string[];
}

export interface CoreMessage {
  msgId: string;
  peer: string;
  outgoing: boolean;
  text: string;
  at: number;
  delivery?: string;
  /** The group the message belongs to; unset for a one-to-one message. `peer` is then the member who wrote it. */
  group?: string | null;
  /** Received in a group: how many of its writer's messages before it never came. */
  missed?: number;
  /** Outgoing in a group: how many members confirmed it. */
  delivered?: number;
  /** Outgoing in a group: how many members it was sealed for. */
  recipients?: number;
}

/** One effect; `kind` says which fields are set. */
export interface CoreEffect {
  kind:
    | "http"
    | "carry"
    | "open"
    | "write"
    | "close"
    | "timer"
    | "needUnlock"
    | "messageAdded"
    | "messageStatus"
    | "friendsChanged"
    | "invitesChanged"
    | "actionDone"
    | "presenceChanged"
    | "connection"
    | "tierChanged"
    | "notify"
    | "resetRequested"
    | "clockSkew"
    | "actionFailed"
    | "accountDeleted"
    | "dropped"
    | "storageFailed"
    | "upload"
    | "download"
    | "mediaReady"
    | "mediaFailed"
    | "groupsChanged"
    | "groupInvitesChanged"
    | "messageReceipts"
    | "notifyGroup";
  req?: number;
  method?: string;
  path?: string;
  authorization?: string;
  body?: Buffer;
  /** carry: how long to wait for the answer before reporting status 0. */
  waitMs?: number;
  conn?: number;
  transport?: "tcp" | "wss";
  host?: string;
  port?: number;
  url?: string;
  at?: number;
  reason?: string;
  message?: CoreMessage;
  msgId?: string;
  state?: string;
  peer?: string;
  online?: boolean;
  action?: string;
  status?: number;
  code?: string;
  /** notifyGroup: the group. */
  group?: string | null;
  /** messageReceipts: how many members confirmed the message. */
  delivered?: number;
  /** messageReceipts: how many members it was sealed for. */
  recipients?: number;
}

export interface CoreGroupMember {
  id: string;
  username?: string | null;
  me: boolean;
  /** A friend of this client; anyone else is reached through the group only. */
  friend: boolean;
  verified: boolean;
  /** This client blocked them. */
  blocked: boolean;
}

export interface CoreGroup {
  id: string;
  /** Unset until the admin's roster arrives, which is where the name is. */
  name?: string | null;
  admin?: string | null;
  /** Who is in it, this client included; empty until the roster arrives. */
  members: CoreGroupMember[];
  /** For the admin: the invitations nobody answered yet. */
  invited: { id: string; username?: string | null; sentAt: number }[];
  unread: number;
  /** This client left it or was taken out: the history is kept, read-only. */
  left: boolean;
  /** Its admin's account is gone: nobody can be added or removed. */
  frozen: boolean;
}

export interface CoreGroupInvite {
  group: string;
  /** The friend who sent it. */
  from: string;
  fromUsername?: string | null;
  members: number;
  sentAt: number;
}

export interface CoreFriend {
  id: string;
  username?: string;
  online: boolean;
  hasSession: boolean;
  unread: number;
  /** Unix ms; a blocked friend is kept, read-only. */
  blockedAt?: number;
  /** Unix ms; their username now belongs to another identity. */
  vanishedAt?: number;
  hasKey: boolean;
  verified: boolean;
}

export interface CoreSentInvite {
  to: string;
  at: number;
}

export interface CoreInvite {
  id: string;
  username: string;
}

export interface Engine {
  /** The device key to keep for the next run; null before `createIdentity`. */
  readonly deviceKey: Buffer | null;
  /** A new identity, whose prekey schedule starts in the week of `now` (ms). */
  createIdentity(now: number): CoreEffect[];
  /**
   * The bot's seed, with its seeded prekey schedule starting at `epoch` (Unix
   * seconds on a week boundary; the id commits to it), and the TS reference
   * client's state file, into a profile with no identity.
   */
  importLegacy(seed: Buffer, epoch: number, stateJson: string | null, now: number): CoreImport;
  start(now: number, network: string): CoreEffect[];
  unlock(now: number): CoreEffect[];
  lock(): CoreEffect[];
  tick(now: number): CoreEffect[];
  sendText(peer: string, text: string, now: number): CoreEffect[];
  retry(msgId: string, now: number): CoreEffect[];
  invite(username: string): CoreEffect[];
  accept(peer: string): CoreEffect[];
  remove(peer: string): CoreEffect[];
  block(peer: string): CoreEffect[];
  unblock(peer: string): CoreEffect[];
  cancel(peer: string): CoreEffect[];
  setPresence(online: boolean, now: number): CoreEffect[];
  myId(): string | null;
  setVerified(peer: string, verified: boolean): CoreEffect[];
  sentInvites(): CoreSentInvite[];
  forget(peer: string): CoreEffect[];
  markRead(peer: string): CoreEffect[];
  rotateKeys(peer: string): CoreEffect[];
  /** Starts the session with `peer` again; the friend is asked to accept. */
  resetSession(peer: string, now: number): CoreEffect[];
  /** Accepts the reset `peer` asked for (a `resetRequested` effect). */
  acceptReset(peer: string, now: number): CoreEffect[];
  /** Declines the reset `peer` asked for; the session stands. */
  declineReset(peer: string): CoreEffect[];
  /** Reports a friend, or with `group` a member of that group; `msgId` is the one message of theirs handed in. */
  report(
    peer: string,
    reason: string,
    msgId: string | null,
    block: boolean,
    note?: string | null,
    group?: string | null,
  ): CoreEffect[];
  setUsername(username: string): CoreEffect[];
  deleteAccount(): CoreEffect[];
  registerApns(token: string, sandbox: boolean): CoreEffect[];
  history(peer: string, before: number | null, limit: number): CoreMessage[];
  /** A group with this client as its admin and only member; the name never reaches the server. */
  createGroup(name: string): CoreEffect[];
  renameGroup(group: string, name: string, now: number): CoreEffect[];
  /** For the admin: invites a friend. */
  inviteToGroup(group: string, peer: string): CoreEffect[];
  cancelGroupInvite(group: string, peer: string): CoreEffect[];
  removeFromGroup(group: string, member: string): CoreEffect[];
  handOverGroup(group: string, to: string): CoreEffect[];
  acceptGroup(group: string): CoreEffect[];
  declineGroup(group: string): CoreEffect[];
  leaveGroup(group: string, now: number): CoreEffect[];
  /** Sealed once for each member. */
  sendGroupText(group: string, text: string, now: number): CoreEffect[];
  groupHistory(group: string, before: number | null, limit: number): CoreMessage[];
  markGroupRead(group: string): CoreEffect[];
  forgetGroup(group: string): CoreEffect[];
  groups(): CoreGroup[];
  groupInvites(): CoreGroupInvite[];
  friends(): CoreFriend[];
  invites(): CoreInvite[];
  fingerprint(peer: string): string | null;
  onHttp(req: number, status: number, body: Buffer, now: number): CoreEffect[];
  onOpened(conn: number, now: number): CoreEffect[];
  onBytes(conn: number, bytes: Buffer, now: number): CoreEffect[];
  /** `reason`: `requested`, `remote`, or anything else for a failure. */
  onClosed(conn: number, reason: string, now: number): CoreEffect[];
  onNetworkChanged(network: string, now: number): CoreEffect[];
}

export interface CoreAddon {
  hqcKeypairFromSeed(seed: Buffer): HqcKeyPair;
  /** The device key a headless owner (the bot) derives from its identity seed. */
  deviceKeyFromSeed(seed: Buffer): Buffer;
  hqcEncapsulate(pk: Buffer): Encapsulation;
  hqcDecapsulate(sk: Buffer, ct: Buffer): Buffer;
  /** A sign-in challenge to `pk` at `origin`; the shared secret never reaches JS. */
  authChallenge(pk: Buffer, origin: string): { ct: Buffer; proof: Buffer };
  /** `scheme://host[:port]` of a URL, as the sign-in proof binds it, or null. */
  originOf(url: string): string | null;
  authProofMatches(expected: Buffer, offered: Buffer): boolean;
  parseConnectProof(password: string): ConnectProof | null;
  /** 32 bytes, a canonical Ed25519 point, not of small order. */
  isSigningKey(raw: Buffer): boolean;
  isFreshTimestamp(ts: number, nowSec: number): boolean;
  verifyConnectProof(publicKey: Buffer, clientid: string, proof: ConnectProof): boolean;
  peerId(publicKeyHex: string): string;
  isPeerId(value: string): boolean;
  keyMatchesId(publicKeyHex: string, id: string): boolean;
  /** The v3 id of an identity record, or null for an invalid record. */
  peerIdOfRecord(publicKeyHex: string, prekeyRootHex: string, epoch: number): string | null;
  recordMatchesId(publicKeyHex: string, prekeyRootHex: string, epoch: number, id: string): boolean;
  /** Whether `prekeyHex` is the prekey at `index` under the root, through nine sibling hashes. */
  prekeyProofMatches(index: number, prekeyHex: string, pathHex: string[], prekeyRootHex: string): boolean;
  /** The period `nowSeconds` falls in under `epoch`, or null before it or past the schedule. */
  prekeyPeriod(epoch: number, nowSeconds: number): number | null;
  /** The id of a seed's identity with its seeded schedule from `epoch`: what BOT_ID and SIM_SEEDS name. */
  seededPeerId(seed: Buffer, epoch: number): string;
  /** The 512 leaves of the prekey tree chain state `c0` starts, 32 bytes each, leaf 0 first. */
  prekeyLeaves(c0: Buffer): Buffer;
  conversationTopic(convoId: string): string;
  handshakeTopic(handshakeId: string): string;
  hqnMsg1Length(payloadLen: number): number;
  hqnFrame(body: Buffer): Buffer;
  readonly MQTT_PROOF_NONCE_TTL_SECONDS: number;
  readonly PEER_ID_LENGTH: number;
  readonly HQC_PUBLIC_KEY_BYTES: number;
  readonly HQC_REVISION: string;
  readonly PROTOCOL_REVISION: string;
  readonly HQN_VERSION: number;
  readonly HQH_VERSION: number;
  /** The key id and first message of an opening request; throws for a body that cannot hold one. */
  hideReadOpeningRequest(body: Buffer): { keyId: number; msg1: Buffer };
  /** The session id a session request opens with; null for a body too short to carry one. */
  hideSessionIdOf(body: Buffer): Buffer | null;
  HideAccepting: new (key: GatewayKeyPair, msg1: Buffer) => HideAccepting;
  HideAccepted: unknown;
  HideGatewayEnd: unknown;
  HidePresenceSplit: new () => HidePresenceSplit;
  /** `base` is the media domain's origin; an empty one carries no file. */
  HideFiles: new (
    base: string,
  ) => HideFiles;
  HideEdge: new () => HideEdge;
  /**
   * The requests of one hide session on paper: the apps' sending rule run
   * against a seeded generator, with no network and no waiting. `profile` is
   * a profile's JSON, or null for the one built into the apps; `writes` are
   * in the order of their time. The opening is the first request, at 0.
   */
  shapeSimulate(profile: string | null, seed: bigint, millis: number, writes: ShapeWrite[]): ShapeShot[];
  HideOpening: {
    start(server: GatewayPublicKey, want: number, connect: Buffer, size: number, window: number): HideOpening;
  };
  HideClientEnd: unknown;
  GatewayKeyPair: new (key: GatewayKey) => GatewayKeyPair;
  HqnGatewayHandshake: HqnGatewayHandshakeClass;
  /** `fromBytes` is for tests that drive the handshake with a stand-in KEM. */
  HqnSecret: { fromBytes(ss: Buffer): HqnSecret };
  HqnMessage2: unknown;
  HqnTransport: unknown;
  Engine: new (options: EngineOptions) => Engine;
}

/** Every name the addon exports, for the conformance test. */
export const CORE_EXPORTS: readonly (keyof CoreAddon)[] = [
  "hqcKeypairFromSeed",
  "deviceKeyFromSeed",
  "hqcEncapsulate",
  "hqcDecapsulate",
  "authChallenge",
  "originOf",
  "authProofMatches",
  "parseConnectProof",
  "isSigningKey",
  "isFreshTimestamp",
  "verifyConnectProof",
  "peerId",
  "isPeerId",
  "keyMatchesId",
  "peerIdOfRecord",
  "recordMatchesId",
  "prekeyProofMatches",
  "prekeyPeriod",
  "seededPeerId",
  "prekeyLeaves",
  "conversationTopic",
  "handshakeTopic",
  "hqnMsg1Length",
  "hqnFrame",
  "MQTT_PROOF_NONCE_TTL_SECONDS",
  "PEER_ID_LENGTH",
  "HQC_PUBLIC_KEY_BYTES",
  "HQC_REVISION",
  "PROTOCOL_REVISION",
  "HQN_VERSION",
  "HQH_VERSION",
  "hideReadOpeningRequest",
  "hideSessionIdOf",
  "HideAccepting",
  "HideAccepted",
  "HideGatewayEnd",
  "HideOpening",
  "HideClientEnd",
  "HidePresenceSplit",
  "HideFiles",
  "HideEdge",
  "shapeSimulate",
  "GatewayKeyPair",
  "HqnGatewayHandshake",
  "HqnSecret",
  "HqnMessage2",
  "HqnTransport",
  "Engine",
];

/** Where the addon is loaded from. */
export function corePath(): string {
  return process.env.HQCHAT_NODE ?? path.join(__dirname, "..", "..", "..", "core", "hqchat-node", "hqchat_node.node");
}

function load(): CoreAddon {
  const file = corePath();
  try {
    return createRequire(__filename)(file) as CoreAddon;
  } catch (e) {
    throw new Error(
      `the core addon did not load from ${file} (${process.platform}/${process.arch}): ` +
        `${(e as Error).message}. Set HQCHAT_NODE, or run core/hqchat-node/build.sh.`,
    );
  }
}

export const core: CoreAddon = load();

/** Whether `value` is an id (64 lowercase hex), for values from JSON. */
export function isPeerId(value: unknown): value is string {
  return typeof value === "string" && core.isPeerId(value);
}
