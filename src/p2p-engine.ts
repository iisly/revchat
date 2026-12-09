import { joinRoom } from 'trystero';
import type { MessageAction, Room } from 'trystero';
import { resolveTextBlobMime } from './media';
import {
  MAX_MEDIA_BYTES,
  MAX_MESSAGE_TEXT_LENGTH,
  MAX_NICKNAME_LENGTH,
  MAX_PEERS_IN_ROOM,
  MAX_REPLY_PREVIEW_LENGTH,
  PeerRateLimiter,
  RATE_LIMITED_PACKET_TYPES,
  isAllowedReaction,
  sanitizeFilename,
  sanitizeId,
  sanitizeString,
  validateChatMessage,
  validateIncomingPacket,
  validateMediaMeta,
} from './security';
import {
  generateUUID,
  normalizeRoomId,
} from './storage';
import {
  ChatMessage,
  MediaKind,
  P2PPacket,
  PeerInfo,
  RemoteCallStream,
  SignalingState,
  UserProfile,
} from './types';

const APP_ID = 'revchat-p2p-v2';
const SEEN_ID_LIMIT = 4000;
const TYPING_SAFETY_TIMEOUT_MS = 4000;
const NAT_WARN_GRACE_MS = 4000;

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
];

export interface P2PEngineCallbacks {
  onSignalingChange: (state: SignalingState) => void;
  onPeersChange: (peers: PeerInfo[]) => void;
  onChatMessage: (msg: ChatMessage) => void;
  onMessageAck: (messageId: string, ackPeerId: string) => void;
  onMessageReaction: (messageId: string, emoji: string, actorId: string) => void;
  onMessageDeleted: (messageId: string, senderId: string) => void;
  onMediaProgress: (transferId: string, pct: number, phase: 'sending' | 'receiving') => void;
  onMediaReceived: (transferId: string, blob: Blob, mimeType: string) => void;
  onMediaCanceled: (transferId: string) => void;
  onMediaFailed: (transferId: string) => void;
  onTypingChange: (typingPeers: { peerId: string; nickname: string }[]) => void;
  onSystemLog: (text: string) => void;
  onCallStreamsChange: (streams: RemoteCallStream[]) => void;
  onLocalStreamUpdated: (
    stream: MediaStream | null,
    videoEnabled: boolean,
    audioMuted: boolean,
    isScreenShare: boolean
  ) => void;
}

interface ActiveMediaMeta {
  transferId: string;
  kind: MediaKind;
  name: string;
  mimeType: string;
  size: number;
  targetPeerId?: string;
  targetPeerName?: string;
  replyTo?: ChatMessage['replyTo'];
  senderName: string;
}

export class P2PEngine {
  private profile: UserProfile;
  private callbacks: P2PEngineCallbacks;
  private roomId: string;

  private myPeerId: string;
  private myTrysteroId = '';

  private room: Room | null = null;
  private pktAction: MessageAction<P2PPacket> | null = null;
  private mediaAction: MessageAction<ArrayBuffer> | null = null;
  private roomUnsubs: Array<() => void> = [];

  private peers = new Map<string, PeerInfo>();
  private incomingTransfers = new Map<string, { senderPeerId: string; isDm: boolean }>();
  private seenTransfers = new Set<string>();
  private activeUploads = new Map<string, { controller: AbortController; targetPeerId?: string }>();

  private signalingStatus: SignalingState['status'] = 'initializing';
  private natWarnedThisSession = false;
  private natWarnTimer: number | null = null;

  private seenPackets = new Set<string>();
  private seenPacketQueue: string[] = [];
  private rateLimiter = new PeerRateLimiter();
  private typingMap = new Map<string, { nickname: string; timer: number }>();

  private destroyed = false;
  private roomGen = 0;

  // Call media state
  private localCallStream: MediaStream | null = null;
  private localHasVideo = false;
  private localAudioMuted = false;
  private localOutputMuted = false;
  private isScreenShare = false;
  private cameraFacingMode: 'user' | 'environment' = 'user';
  private hasMultipleCameras = false;
  private micAudioTrack: MediaStreamTrack | null = null;
  private screenAudioTrack: MediaStreamTrack | null = null;
  private mixedAudioTrack: MediaStreamTrack | null = null;
  private screenAudioCtx: AudioContext | null = null;
  private remoteStreams = new Map<string, RemoteCallStream>();
  private remoteStreamCleanups = new Map<string, () => void>();
  private wakeLockSentinel: any = null;

  private readonly onVisibilityChange = () => {
    if (this.destroyed) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      if (this.localCallStream) {
        void this.acquireWakeLock();
      }
    }
  };

  constructor(
    profile: UserProfile,
    initialRoomId: string,
    callbacks: P2PEngineCallbacks
  ) {
    this.profile = { ...profile };
    this.roomId = normalizeRoomId(initialRoomId);
    this.callbacks = callbacks;
    this.myPeerId = sanitizeId(profile.clientId).toLowerCase();
  }

  public async start(): Promise<void> {
    if (this.destroyed) return;

    await this.joinActiveRoom(this.roomGen);
    if (this.destroyed) return;

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
    this.emitSignalingState();
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.roomGen++;
    this.leaveCall();
    this.broadcastLeaveSync();

    this.clearNatWarnTimer();
    this.clearAllTyping();

    for (const upload of this.activeUploads.values()) {
      upload.controller.abort();
    }
    this.activeUploads.clear();

    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }

    void this.teardownRoom();
  }

  public getMyPeerId(): string {
    return this.myPeerId;
  }

  public updateProfile(profile: UserProfile): void {
    const oldNick = this.profile.nickname;
    this.profile = { ...profile };
    if (oldNick !== profile.nickname) {
      const safeNick = sanitizeString(profile.nickname, MAX_NICKNAME_LENGTH, 'peer').trim();
      if (!safeNick) return;
      this.profile.nickname = safeNick;
      if (oldNick !== safeNick) {
        this.callbacks.onSystemLog(`${oldNick} is now known as ${safeNick}`);
      }
      this.sendPacketAll('NICK_CHANGE', { nickname: safeNick });
    }
  }

  public async switchRoom(newRoomId: string): Promise<void> {
    const normalized = normalizeRoomId(newRoomId);
    if (normalized === this.roomId && this.room !== null) return;

    const gen = ++this.roomGen;
    this.leaveCall();
    this.broadcastLeaveSync();
    for (const upload of this.activeUploads.values()) {
      upload.controller.abort();
    }
    this.activeUploads.clear();

    this.natWarnedThisSession = false;
    this.myTrysteroId = '';
    this.roomId = normalized;
    this.remoteStreams.clear();
    this.peers.clear();
    this.incomingTransfers.clear();
    this.seenTransfers.clear();
    this.clearAllTyping();

    this.emitPeersChange();
    this.emitTypingChange();
    this.emitSignalingState();

    await this.teardownRoom();
    if (this.destroyed || this.roomGen !== gen) return;

    await this.joinActiveRoom(gen);
  }

  private buildRtcConfig(): RTCConfiguration {
    return { iceServers: [...DEFAULT_ICE_SERVERS] };
  }

  private clearRemoteStreamCleanups(): void {
    for (const fn of this.remoteStreamCleanups.values()) {
      fn();
    }
    this.remoteStreamCleanups.clear();
  }

  private clearNatWarnTimer(): void {
    if (this.natWarnTimer !== null) {
      clearTimeout(this.natWarnTimer);
      this.natWarnTimer = null;
    }
  }

  private async teardownRoom(): Promise<void> {
    this.clearNatWarnTimer();
    this.clearRemoteStreamCleanups();
    for (const unsub of this.roomUnsubs) {
      try {
        unsub();
      } catch {
        // ignore
      }
    }
    this.roomUnsubs = [];
    this.pktAction = null;
    this.mediaAction = null;

    if (this.room) {
      const old = this.room;
      this.room = null;
      try {
        await old.leave();
      } catch {
        // ignore
      }
    }
  }

  private removePeerState(peerId: string): void {
    const streamCleanup = this.remoteStreamCleanups.get(peerId);
    if (streamCleanup) {
      streamCleanup();
      this.remoteStreamCleanups.delete(peerId);
    }
    this.peers.delete(peerId);
    this.clearPeerTyping(peerId);
    if (this.remoteStreams.delete(peerId)) {
      this.callbacks.onCallStreamsChange(Array.from(this.remoteStreams.values()));
    }
    this.emitPeersChange();
  }

  private async joinActiveRoom(gen = this.roomGen): Promise<void> {
    if (this.destroyed || this.roomGen !== gen) return;
    this.signalingStatus = 'initializing';
    this.emitSignalingState();

    try {
      const room = joinRoom(
        {
          appId: APP_ID,
          identity: 'none',
          maxUsers: MAX_PEERS_IN_ROOM,
          maxReceiveBytes: MAX_MEDIA_BYTES + 131_072,
          rtcConfig: this.buildRtcConfig(),
          relayConfig: {
            redundancy: 5,
            warnOnRelayFailure: false,
          },
        },
        this.roomId
      );
      this.room = room;

      const pktAction = room.makeAction<P2PPacket>('pkt');
      const mediaAction = room.makeAction<ArrayBuffer>('media');
      this.pktAction = pktAction;
      this.mediaAction = mediaAction;

      this.roomUnsubs.push(
        pktAction.onMessage((raw, ctx) => {
          const packet = validateIncomingPacket(raw);
          if (!packet) return;
          if (packet.roomId !== this.roomId) return;
          if (RATE_LIMITED_PACKET_TYPES.has(packet.type) && !this.rateLimiter.allow(ctx.peerId)) {
            return;
          }

          this.handleIncomingPacket(packet, ctx.peerId);
        }),

        mediaAction.onReceive((ctx) => {
          if (ctx.byteLength > MAX_MEDIA_BYTES + 131_072) return false;
          const meta = this.parseMediaMeta(ctx.metadata);
          if (!meta) return false;
          if (meta.targetPeerId && (!this.myTrysteroId || meta.targetPeerId !== this.myTrysteroId)) {
            return false;
          }
          if (!this.rateLimiter.allow(ctx.peerId)) return false;
          if (this.seenTransfers.has(meta.transferId)) return false;

          this.ensurePlaceholderMediaMessage(meta, ctx.peerId);
          return true;
        }),

        mediaAction.onReceiveProgress((pct, ctx) => {
          const meta = this.parseMediaMeta(ctx.metadata);
          if (!meta || this.seenTransfers.has(meta.transferId)) return;
          const incoming = this.incomingTransfers.get(meta.transferId);
          if (!incoming || incoming.senderPeerId !== ctx.peerId) return;
          this.callbacks.onMediaProgress(meta.transferId, Math.round(pct * 100), 'receiving');
        }),

        mediaAction.onMessage((rawBuf, ctx) => {
          const meta = this.parseMediaMeta(ctx.metadata);
          if (!meta) return;
          this.handleIncomingMediaBinary(rawBuf, meta, ctx.peerId);
        }),

        room.onPeerJoin(({ peerId }) => {
          this.clearNatWarnTimer();
          this.sendHelloPacketToTarget(peerId);
          if (this.localCallStream) {
            void room.addStream(this.localCallStream, {
              target: peerId,
              metadata: this.streamMetadata(),
            }).catch(() => {});
          }
        }),

        room.onPeerLeave(({ peerId }) => {
          this.removePeerState(peerId);
        }),

        room.onPeerStream((stream, ctx) => {
          const peerId = ctx.peerId;
          const prevCleanup = this.remoteStreamCleanups.get(peerId);
          if (prevCleanup) {
            prevCleanup();
            this.remoteStreamCleanups.delete(peerId);
          }

          const peerInfo = this.peers.get(peerId);
          const metaObj = ctx.metadata as Record<string, unknown> | undefined;
          const hasVideo =
            typeof metaObj?.hasVideo === 'boolean'
              ? metaObj.hasVideo
              : stream.getVideoTracks().some((t) => t.readyState === 'live');
          const isScreenShare = Boolean(metaObj?.isScreenShare);
          const audioMuted =
            typeof metaObj?.audioMuted === 'boolean'
              ? metaObj.audioMuted
              : Boolean(peerInfo?.audioMuted);
          const deafened =
            typeof metaObj?.deafened === 'boolean'
              ? metaObj.deafened
              : Boolean(peerInfo?.deafened);
          const nickname = peerInfo?.nickname || peerId.slice(-6);

          const entry: RemoteCallStream = {
            peerId,
            nickname,
            stream,
            hasVideo,
            isScreenShare,
            audioMuted,
            deafened,
          };
          this.remoteStreams.set(peerId, entry);
          if (peerInfo) {
            peerInfo.inCall = true;
            peerInfo.hasVideo = hasVideo;
            peerInfo.isScreenShare = isScreenShare;
            peerInfo.audioMuted = audioMuted;
            peerInfo.deafened = deafened;
            this.emitPeersChange();
          }
          this.callbacks.onCallStreamsChange(Array.from(this.remoteStreams.values()));

          const cleanups: Array<() => void> = [];
          const boundTracks = new Set<MediaStreamTrack>();

          const syncTrackState = () => {
            if (this.remoteStreams.get(peerId)?.stream !== stream) return;
            const curPeer = this.peers.get(peerId);
            const tracks = stream.getTracks();
            const active = tracks.length > 0 && tracks.some((t) => t.readyState === 'live');
            if (!active) {
              this.remoteStreamCleanups.get(peerId)?.();
              this.remoteStreamCleanups.delete(peerId);
              this.remoteStreams.delete(peerId);
              if (curPeer) {
                curPeer.inCall = false;
                curPeer.hasVideo = false;
                curPeer.isScreenShare = false;
                curPeer.audioMuted = false;
                curPeer.deafened = false;
                this.emitPeersChange();
              }
              this.callbacks.onCallStreamsChange(Array.from(this.remoteStreams.values()));
            } else {
              const cur = this.remoteStreams.get(peerId);
              if (cur) {
                cur.hasVideo = stream.getVideoTracks().some((t) => t.readyState === 'live');
                if (!cur.hasVideo) cur.isScreenShare = false;
                this.callbacks.onCallStreamsChange(Array.from(this.remoteStreams.values()));
              }
            }
          };

          const bindTrackEnded = (t: MediaStreamTrack) => {
            if (boundTracks.has(t)) return;
            boundTracks.add(t);
            t.addEventListener('ended', syncTrackState);
            cleanups.push(() => t.removeEventListener('ended', syncTrackState));
          };

          const onAddTrack = (ev: MediaStreamTrackEvent) => {
            if (ev.track) bindTrackEnded(ev.track);
            syncTrackState();
          };

          stream.addEventListener('removetrack', syncTrackState);
          stream.addEventListener('addtrack', onAddTrack);
          cleanups.push(() => {
            stream.removeEventListener('removetrack', syncTrackState);
            stream.removeEventListener('addtrack', onAddTrack);
          });
          for (const t of stream.getTracks()) {
            bindTrackEnded(t);
          }

          this.remoteStreamCleanups.set(peerId, () => {
            for (const fn of cleanups) {
              fn();
            }
          });
        }),

        room.onError((err) => {
          if (err.code === 'peer-connect-failed') {
            if (this.natWarnedThisSession) return;
            if (this.peers.size > 0 || Object.keys(room.getPeers()).length > 0) return;
            if (this.natWarnTimer === null) {
              const roomAtError = room;
              this.natWarnTimer = window.setTimeout(() => {
                this.natWarnTimer = null;
                if (this.destroyed || this.room !== roomAtError || this.natWarnedThisSession) return;
                if (this.peers.size > 0 || Object.keys(roomAtError.getPeers()).length > 0) return;
                this.natWarnedThisSession = true;
                this.callbacks.onSystemLog(
                  'Could not connect directly to a peer (restricted network/firewall).'
                );
              }, NAT_WARN_GRACE_MS);
            }
          }
        })
      );

      await room.ready;
      if (this.destroyed || this.room !== room || this.roomGen !== gen) return;

      const self = await room.getSelf();
      if (this.destroyed || this.room !== room || this.roomGen !== gen) return;
      this.myTrysteroId = self.peerId;

      this.signalingStatus = 'ready';
      this.emitSignalingState();
    } catch {
      if (this.destroyed || this.roomGen !== gen) return;
      this.signalingStatus = 'offline';
      this.emitSignalingState();
    }
  }

  private createBasePacket(type: P2PPacket['type'], payload: any): P2PPacket {
    const packet: P2PPacket = {
      packetId: generateUUID(),
      type,
      roomId: this.roomId,
      senderId: this.myPeerId,
      senderName: this.profile.nickname,
      timestamp: Date.now(),
      payload,
    };
    this.markPacketSeen(packet.packetId);
    return packet;
  }

  private sendPacketAll(type: P2PPacket['type'], payload: any): void {
    const packet = this.createBasePacket(type, payload);
    this.sendRawBroadcast(packet);
  }

  private sendRawBroadcast(packet: P2PPacket): void {
    if (this.pktAction) {
      void this.pktAction.send(packet).catch(() => {});
    }
  }

  private sendRawUnicast(packet: P2PPacket, targetPeerId: string): void {
    if (this.pktAction) {
      void this.pktAction.send(packet, { target: targetPeerId }).catch(() => {});
    }
  }

  private markPacketSeen(packetId: string): boolean {
    if (this.seenPackets.has(packetId)) return true;
    this.seenPackets.add(packetId);
    this.seenPacketQueue.push(packetId);
    if (this.seenPacketQueue.length > SEEN_ID_LIMIT) {
      const oldest = this.seenPacketQueue.shift();
      if (oldest) this.seenPackets.delete(oldest);
    }
    return false;
  }

  private markTransferSeen(transferId: string): void {
    this.seenTransfers.add(transferId);
    if (this.seenTransfers.size > SEEN_ID_LIMIT) {
      const oldest = this.seenTransfers.values().next().value;
      if (oldest !== undefined) this.seenTransfers.delete(oldest);
    }
  }

  private trackIncomingTransfer(transferId: string, senderPeerId: string, isDm: boolean): void {
    if (this.incomingTransfers.has(transferId)) return;
    this.incomingTransfers.set(transferId, { senderPeerId, isDm });
    if (this.incomingTransfers.size > SEEN_ID_LIMIT) {
      const oldest = this.incomingTransfers.keys().next().value;
      if (oldest !== undefined) this.incomingTransfers.delete(oldest);
    }
  }

  private streamMetadata() {
    return {
      hasVideo: this.localHasVideo,
      isScreenShare: this.isScreenShare,
      audioMuted: this.localAudioMuted,
      deafened: this.localOutputMuted,
    };
  }

  private callStatePayload() {
    return {
      inCall: Boolean(this.localCallStream),
      ...this.streamMetadata(),
    };
  }

  private broadcastCallState(): void {
    this.sendPacketAll('CALL_STATE', this.callStatePayload());
  }

  public setCallOutputMuted(muted: boolean): void {
    if (this.localOutputMuted === muted) return;
    this.localOutputMuted = muted;
    if (this.localCallStream) {
      this.broadcastCallState();
    }
  }

  private helloPayload() {
    return {
      nickname: this.profile.nickname,
      ...this.callStatePayload(),
    };
  }

  private sendHelloPacketToTarget(targetPeerId: string): void {
    const packet = this.createBasePacket('HELLO', this.helloPayload());
    this.sendRawUnicast(packet, targetPeerId);
  }

  private handleIncomingPacket(packet: P2PPacket, senderPeerId: string): void {
    if (packet.roomId !== this.roomId) return;
    if (this.markPacketSeen(packet.packetId)) return;

    const existed = this.peers.has(senderPeerId);
    if (packet.type !== 'LEAVE') {
      const nickHint =
        packet.type === 'NICK_CHANGE' && existed
          ? this.peers.get(senderPeerId)!.nickname
          : packet.senderName;
      this.upsertPeer(
        senderPeerId,
        nickHint,
        packet.type === 'HELLO' ? packet.payload : undefined
      );
    }

    switch (packet.type) {
      case 'HELLO': {
        if (!existed) {
          this.sendHelloPacketToTarget(senderPeerId);
        }
        break;
      }

      case 'CHAT_MSG': {
        const msgObj = packet.payload?.message ?? packet.payload;
        const msg = validateChatMessage(msgObj, this.roomId);
        if (!msg) break;
        msg.senderId = senderPeerId;
        if (msg.targetPeerId && (!this.myTrysteroId || msg.targetPeerId !== this.myTrysteroId)) {
          break;
        }

        this.clearPeerTyping(senderPeerId);
        this.callbacks.onChatMessage(msg);

        // Unicast ACK strictly to sender (no room amplification)
        const ack = this.createBasePacket('CHAT_ACK', {
          messageId: msg.id,
        });
        this.sendRawUnicast(ack, senderPeerId);
        break;
      }

      case 'CHAT_ACK': {
        const messageId = sanitizeId(packet.payload?.messageId);
        if (messageId) {
          this.callbacks.onMessageAck(messageId, senderPeerId);
        }
        break;
      }

      case 'REACTION': {
        const messageId = sanitizeId(packet.payload?.messageId);
        const emoji = String(packet.payload?.emoji || '');
        if (!messageId || !isAllowedReaction(emoji)) break;
        this.callbacks.onMessageReaction(messageId, emoji, senderPeerId);
        break;
      }

      case 'DELETE_MSG': {
        const messageId = sanitizeId(packet.payload?.messageId);
        if (!messageId) break;
        this.callbacks.onMessageDeleted(messageId, senderPeerId);
        break;
      }

      case 'MEDIA_CANCEL': {
        const transferId = sanitizeId(packet.payload?.transferId);
        if (!transferId) break;
        const activeUpload = this.activeUploads.get(transferId);
        if (activeUpload) {
          // Only allow the intended recipient of a 1:1 DM upload to cancel our outgoing upload
          if (!activeUpload.targetPeerId || activeUpload.targetPeerId !== senderPeerId) {
            break;
          }
          activeUpload.controller.abort();
          this.activeUploads.delete(transferId);
          this.callbacks.onMediaCanceled(transferId);
          break;
        }

        const incoming = this.incomingTransfers.get(transferId);
        if (!incoming || incoming.senderPeerId !== senderPeerId) break;
        if (this.seenTransfers.has(transferId)) break;

        this.markTransferSeen(transferId);
        this.callbacks.onMediaCanceled(transferId);
        break;
      }

      case 'CALL_STATE': {
        const peer = this.peers.get(senderPeerId);
        const inCall = Boolean(packet.payload?.inCall);
        const hasVideo = Boolean(packet.payload?.hasVideo);
        const isScreenShare = Boolean(packet.payload?.isScreenShare);
        const audioMuted = Boolean(packet.payload?.audioMuted);
        const deafened = Boolean(packet.payload?.deafened);
        if (peer) {
          peer.inCall = inCall;
          peer.hasVideo = hasVideo;
          peer.isScreenShare = isScreenShare;
          peer.audioMuted = inCall ? audioMuted : false;
          peer.deafened = inCall ? deafened : false;
          this.emitPeersChange();
        }
        const curStream = this.remoteStreams.get(senderPeerId);
        if (!inCall && curStream) {
          this.remoteStreamCleanups.get(senderPeerId)?.();
          this.remoteStreamCleanups.delete(senderPeerId);
          this.remoteStreams.delete(senderPeerId);
          this.callbacks.onCallStreamsChange(Array.from(this.remoteStreams.values()));
        } else if (inCall && curStream) {
          curStream.hasVideo = hasVideo;
          curStream.isScreenShare = isScreenShare;
          curStream.audioMuted = audioMuted;
          curStream.deafened = deafened;
          this.callbacks.onCallStreamsChange(Array.from(this.remoteStreams.values()));
        }
        break;
      }

      case 'TYPING': {
        if (Boolean(packet.payload?.isTyping)) {
          this.setPeerTyping(senderPeerId, packet.senderName);
        } else {
          this.clearPeerTyping(senderPeerId);
        }
        break;
      }

      case 'NICK_CHANGE': {
        const newNick = sanitizeString(
          packet.payload?.nickname,
          MAX_NICKNAME_LENGTH,
          packet.senderName
        ).trim();
        if (!newNick) break;
        const existing = this.peers.get(senderPeerId);
        if (existing) {
          const oldNick = existing.nickname;
          existing.nickname = newNick;
          const remoteStream = this.remoteStreams.get(senderPeerId);
          if (remoteStream) {
            remoteStream.nickname = newNick;
            this.callbacks.onCallStreamsChange(Array.from(this.remoteStreams.values()));
          }
          this.emitPeersChange();
          if (oldNick !== newNick) {
            this.callbacks.onSystemLog(`${oldNick} is now known as ${newNick}`);
          }
        }
        break;
      }

      case 'LEAVE': {
        if (this.peers.has(senderPeerId)) {
          this.removePeerState(senderPeerId);
        }
        break;
      }
    }
  }

  private upsertPeer(peerId: string, nickname: string, helloData?: any): void {
    if (!peerId) return;
    if (!this.peers.has(peerId) && this.peers.size >= MAX_PEERS_IN_ROOM) return;
    this.clearNatWarnTimer();
    const safeNick = sanitizeString(nickname, MAX_NICKNAME_LENGTH, peerId.slice(-6)).trim();

    const existing = this.peers.get(peerId);
    let streamStateChanged = false;
    let peerNick = '';
    if (existing) {
      existing.nickname = safeNick || existing.nickname;
      peerNick = existing.nickname;
      if (typeof helloData?.inCall === 'boolean') existing.inCall = helloData.inCall;
      if (typeof helloData?.hasVideo === 'boolean') existing.hasVideo = helloData.hasVideo;
      if (typeof helloData?.isScreenShare === 'boolean') existing.isScreenShare = helloData.isScreenShare;
      if (typeof helloData?.audioMuted === 'boolean') existing.audioMuted = helloData.audioMuted;
      if (typeof helloData?.deafened === 'boolean') existing.deafened = helloData.deafened;
    } else {
      const initialNick = safeNick || peerId.slice(-6);
      peerNick = initialNick;
      this.peers.set(peerId, {
        peerId,
        nickname: initialNick,
        inCall: Boolean(helloData?.inCall),
        hasVideo: Boolean(helloData?.hasVideo),
        isScreenShare: Boolean(helloData?.isScreenShare),
        audioMuted: Boolean(helloData?.audioMuted),
        deafened: Boolean(helloData?.deafened),
      });
    }
    const rs = this.remoteStreams.get(peerId);
    if (rs) {
      if (rs.nickname !== peerNick) {
        rs.nickname = peerNick;
        streamStateChanged = true;
      }
      if (typeof helloData?.audioMuted === 'boolean' && rs.audioMuted !== helloData.audioMuted) {
        rs.audioMuted = helloData.audioMuted;
        streamStateChanged = true;
      }
      if (typeof helloData?.deafened === 'boolean' && rs.deafened !== helloData.deafened) {
        rs.deafened = helloData.deafened;
        streamStateChanged = true;
      }
    }
    if (streamStateChanged) {
      this.callbacks.onCallStreamsChange(Array.from(this.remoteStreams.values()));
    }
    this.emitPeersChange();
  }

  public sendChatMessage(
    text: string,
    replyTo?: ChatMessage['replyTo'],
    whisperPeer?: { peerId: string; nickname: string }
  ): ChatMessage {
    const cleanText = sanitizeString(text, MAX_MESSAGE_TEXT_LENGTH).trim();
    const now = Date.now();
    const msg: ChatMessage = {
      id: generateUUID(),
      roomId: this.roomId,
      senderId: this.myPeerId,
      senderName: this.profile.nickname,
      text: cleanText,
      timestamp: now,
      replyTo,
      targetPeerId: whisperPeer?.peerId,
      targetPeerName: whisperPeer?.nickname,
      ackedBy: [],
      deliveryState: 'sent',
    };

    const packet = this.createBasePacket('CHAT_MSG', { message: msg });
    if (whisperPeer) {
      this.sendRawUnicast(packet, whisperPeer.peerId);
    } else {
      this.sendRawBroadcast(packet);
    }
    return msg;
  }

  public sendReaction(messageId: string, emoji: string): void {
    if (!isAllowedReaction(emoji)) return;
    this.sendPacketAll('REACTION', { messageId, emoji });
  }

  public deleteMessage(messageId: string): void {
    this.sendPacketAll('DELETE_MSG', { messageId });
  }

  private parseMediaMeta(raw: unknown): ActiveMediaMeta | null {
    if (!raw || typeof raw !== 'object') return null;
    const r = raw as Record<string, unknown>;
    const attachment = validateMediaMeta(r);
    if (!attachment) return null;
    const senderName = sanitizeString(r.senderName, MAX_NICKNAME_LENGTH, 'peer').trim() || 'peer';
    const targetPeerId = r.targetPeerId ? sanitizeId(r.targetPeerId) : undefined;
    const targetPeerName = r.targetPeerName
      ? sanitizeString(r.targetPeerName, MAX_NICKNAME_LENGTH)
      : undefined;

    let replyTo: ChatMessage['replyTo'] | undefined;
    if (r.replyTo && typeof r.replyTo === 'object') {
      const rp = r.replyTo as Record<string, unknown>;
      const rId = sanitizeId(rp.id);
      const rSender = sanitizeString(rp.senderName, MAX_NICKNAME_LENGTH);
      const rText = sanitizeString(rp.text, MAX_REPLY_PREVIEW_LENGTH);
      if (rId && rSender && rText) {
        replyTo = { id: rId, senderName: rSender, text: rText };
      }
    }

    return {
      transferId: attachment.transferId,
      kind: attachment.kind,
      name: attachment.name,
      mimeType: attachment.mimeType,
      size: attachment.size,
      targetPeerId: targetPeerId || undefined,
      targetPeerName: targetPeerName || undefined,
      replyTo,
      senderName,
    };
  }

  private ensurePlaceholderMediaMessage(meta: ActiveMediaMeta, senderPeerId: string): void {
    if (this.incomingTransfers.has(meta.transferId)) return;
    const msgId = meta.transferId;
    this.trackIncomingTransfer(meta.transferId, senderPeerId, Boolean(meta.targetPeerId));

    const msg: ChatMessage = {
      id: msgId,
      roomId: this.roomId,
      senderId: senderPeerId,
      senderName: meta.senderName,
      text: '',
      timestamp: Date.now(),
      replyTo: meta.replyTo,
      targetPeerId: meta.targetPeerId,
      targetPeerName: meta.targetPeerName,
      ackedBy: [],
      attachment: {
        transferId: meta.transferId,
        kind: meta.kind,
        name: meta.name,
        mimeType: meta.mimeType,
        size: meta.size,
        progress: 0,
        status: 'receiving',
      },
    };
    this.callbacks.onChatMessage(msg);
  }

  private handleIncomingMediaBinary(
    rawBuf: ArrayBuffer,
    meta: ActiveMediaMeta,
    senderPeerId: string
  ): void {
    if (meta.targetPeerId && (!this.myTrysteroId || meta.targetPeerId !== this.myTrysteroId)) return;
    const incoming = this.incomingTransfers.get(meta.transferId);
    if (incoming && incoming.senderPeerId !== senderPeerId) return;
    if (this.seenTransfers.has(meta.transferId)) return;
    this.markTransferSeen(meta.transferId);

    if (rawBuf.byteLength > MAX_MEDIA_BYTES) {
      this.callbacks.onMediaCanceled(meta.transferId);
      return;
    }

    const bytes = new Uint8Array(rawBuf);
    const resolvedMime = resolveTextBlobMime(bytes, meta.mimeType, meta.name);
    const blob = new Blob([rawBuf], { type: resolvedMime });
    this.callbacks.onMediaReceived(meta.transferId, blob, resolvedMime);

    const ack = this.createBasePacket('CHAT_ACK', {
      messageId: meta.transferId,
    });
    this.sendRawUnicast(ack, senderPeerId);
  }

  public async sendMediaAttachment(
    blob: Blob,
    meta: { kind: MediaKind; name: string; mimeType: string },
    replyTo?: ChatMessage['replyTo'],
    whisperPeer?: { peerId: string; nickname: string },
    onCreated?: (msg: ChatMessage) => void
  ): Promise<ChatMessage> {
    const transferId = generateUUID();
    const safeName = sanitizeFilename(meta.name);
    const rawBuf = await blob.arrayBuffer();
    if (rawBuf.byteLength > MAX_MEDIA_BYTES) {
      throw new Error('File exceeds 25 MB limit.');
    }

    const activePeers = this.room ? this.room.getPeers() : {};
    const targetPeerId = whisperPeer?.peerId;
    const hasWebRtcTargets = targetPeerId
      ? Boolean(targetPeerId in activePeers)
      : Object.keys(activePeers).length > 0;
    const willStreamWebRtc = Boolean(this.mediaAction && hasWebRtcTargets);

    const msg: ChatMessage = {
      id: transferId,
      roomId: this.roomId,
      senderId: this.myPeerId,
      senderName: this.profile.nickname,
      text: '',
      timestamp: Date.now(),
      replyTo,
      targetPeerId,
      targetPeerName: whisperPeer?.nickname,
      ackedBy: [],
      deliveryState: willStreamWebRtc ? 'sending' : 'sent',
      attachment: {
        transferId,
        kind: meta.kind,
        name: safeName,
        mimeType: meta.mimeType,
        size: rawBuf.byteLength,
        progress: willStreamWebRtc ? 0 : 100,
        status: willStreamWebRtc ? 'sending' : 'ready',
      },
    };

    onCreated?.(msg);

    const metadata = {
      transferId,
      kind: meta.kind,
      name: safeName,
      mimeType: meta.mimeType,
      size: rawBuf.byteLength,
      ...(whisperPeer ? { targetPeerId: whisperPeer.peerId, targetPeerName: whisperPeer.nickname } : {}),
      ...(replyTo ? { replyTo } : {}),
      senderName: this.profile.nickname,
    };

    if (willStreamWebRtc && this.mediaAction) {
      const ctrl = new AbortController();
      this.activeUploads.set(transferId, { controller: ctrl, targetPeerId });
      const sendOpts: Parameters<typeof this.mediaAction.send>[1] = {
        metadata,
        signal: ctrl.signal,
        onProgress: (pct) => {
          this.callbacks.onMediaProgress(transferId, Math.min(99, Math.round(pct * 100)), 'sending');
        },
        ...(targetPeerId ? { target: targetPeerId } : {}),
      };
      void this.mediaAction
        .send(rawBuf, sendOpts)
        .then(() => {
          this.activeUploads.delete(transferId);
          this.callbacks.onMediaProgress(transferId, 100, 'sending');
        })
        .catch(() => {
          this.activeUploads.delete(transferId);
          if (ctrl.signal.aborted) return;
          this.callbacks.onMediaFailed(transferId);
        });
    }

    return msg;
  }

  public cancelMediaTransfer(transferId: string): void {
    const activeUpload = this.activeUploads.get(transferId);
    if (activeUpload) {
      activeUpload.controller.abort();
      this.activeUploads.delete(transferId);
      if (activeUpload.targetPeerId) {
        const packet = this.createBasePacket('MEDIA_CANCEL', { transferId });
        this.sendRawUnicast(packet, activeUpload.targetPeerId);
      } else {
        this.sendPacketAll('MEDIA_CANCEL', { transferId });
      }
      this.callbacks.onMediaCanceled(transferId);
      return;
    }

    const incoming = this.incomingTransfers.get(transferId);
    if (incoming && !this.seenTransfers.has(transferId)) {
      this.markTransferSeen(transferId);
      if (incoming.isDm) {
        const packet = this.createBasePacket('MEDIA_CANCEL', { transferId });
        this.sendRawUnicast(packet, incoming.senderPeerId);
      }
      this.callbacks.onMediaCanceled(transferId);
    }
  }

  public sendTyping(isTyping: boolean): void {
    this.sendPacketAll('TYPING', { isTyping });
  }

  // =========================================================================
  // CALLS (VOICE / VIDEO / SCREEN SHARE)
  // =========================================================================
  public canSwitchCamera(): boolean {
    return this.hasMultipleCameras;
  }

  private async detectMultipleCameras(): Promise<void> {
    try {
      if (!navigator.mediaDevices?.enumerateDevices) {
        this.hasMultipleCameras = false;
        return;
      }
      const devices = await navigator.mediaDevices.enumerateDevices();
      this.hasMultipleCameras = devices.filter((d) => d.kind === 'videoinput').length >= 2;
    } catch {
      this.hasMultipleCameras = false;
    }
  }

  private teardownScreenAudioMixer(restoreMicToStream: boolean): void {
    if (this.screenAudioTrack) {
      try {
        this.screenAudioTrack.stop();
      } catch {
        // ignore
      }
      this.screenAudioTrack = null;
    }
    if (this.mixedAudioTrack) {
      if (this.localCallStream) {
        this.localCallStream.removeTrack(this.mixedAudioTrack);
      }
      try {
        this.mixedAudioTrack.stop();
      } catch {
        // ignore
      }
      this.mixedAudioTrack = null;
    }
    if (this.screenAudioCtx) {
      try {
        void this.screenAudioCtx.close();
      } catch {
        // ignore
      }
      this.screenAudioCtx = null;
    }
    if (
      restoreMicToStream &&
      this.localCallStream &&
      this.micAudioTrack &&
      this.micAudioTrack.readyState === 'live' &&
      !this.localCallStream.getAudioTracks().includes(this.micAudioTrack)
    ) {
      this.localCallStream.addTrack(this.micAudioTrack);
    }
  }

  private buildCameraVideoConstraints(base: MediaTrackConstraints): MediaTrackConstraints {
    return {
      ...base,
      width: { ideal: 1280 },
      height: { ideal: 720 },
      frameRate: { ideal: 30 },
    };
  }

  private stopMediaStream(stream: MediaStream | null | undefined): void {
    if (!stream) return;
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // ignore
      }
    }
  }

  public async startCall(options: { video: boolean }): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone / camera access requires HTTPS or localhost.');
    }
    if (this.localCallStream) {
      this.leaveCall();
    }

    const genAtStart = this.roomGen;
    const constraints: MediaStreamConstraints = {
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: options.video
        ? this.buildCameraVideoConstraints({ facingMode: this.cameraFacingMode })
        : false,
    };

    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    await this.detectMultipleCameras();
    if (this.destroyed || this.roomGen !== genAtStart) {
      this.stopMediaStream(stream);
      return;
    }
    this.localCallStream = stream;
    this.micAudioTrack = stream.getAudioTracks()[0] || null;
    this.localHasVideo = options.video;
    this.localAudioMuted = false;
    this.localOutputMuted = false;
    this.isScreenShare = false;

    for (const track of stream.getTracks()) {
      if (track.kind === 'audio') {
        track.addEventListener('mute', () => {
          this.callbacks.onSystemLog('Microphone interrupted by OS/phone call.');
        });
      }
    }

    void this.acquireWakeLock();

    if (this.room) {
      await this.room.addStream(stream, {
        metadata: this.streamMetadata(),
      });
    }
    this.broadcastCallState();
    this.callbacks.onLocalStreamUpdated(stream, this.localHasVideo, this.localAudioMuted, false);
  }

  public toggleMute(): boolean {
    if (!this.localCallStream) return false;
    this.localAudioMuted = !this.localAudioMuted;
    if (this.micAudioTrack) {
      this.micAudioTrack.enabled = !this.localAudioMuted;
    } else {
      for (const t of this.localCallStream.getAudioTracks()) {
        t.enabled = !this.localAudioMuted;
      }
    }
    this.broadcastCallState();
    this.callbacks.onLocalStreamUpdated(
      this.localCallStream,
      this.localHasVideo,
      this.localAudioMuted,
      this.isScreenShare
    );
    return this.localAudioMuted;
  }

  public async toggleVideo(): Promise<boolean> {
    if (!this.localCallStream) return false;
    const existingVideo = this.localCallStream.getVideoTracks()[0];

    if (existingVideo && this.localHasVideo && !this.isScreenShare) {
      this.localCallStream.removeTrack(existingVideo);
      existingVideo.stop();
      this.localHasVideo = false;
      if (this.room) {
        await this.room.addStream(this.localCallStream, {
          metadata: this.streamMetadata(),
        });
      }
      this.broadcastCallState();
      this.callbacks.onLocalStreamUpdated(
        this.localCallStream,
        false,
        this.localAudioMuted,
        false
      );
      return false;
    }

    const genAtStart = this.roomGen;
    const streamAtStart = this.localCallStream;
    const camStream = await navigator.mediaDevices.getUserMedia({
      video: this.buildCameraVideoConstraints({ facingMode: this.cameraFacingMode }),
    });
    await this.detectMultipleCameras();
    const newTrack = camStream.getVideoTracks()[0];
    if (
      this.destroyed ||
      this.roomGen !== genAtStart ||
      this.localCallStream !== streamAtStart ||
      !this.localCallStream ||
      !newTrack
    ) {
      this.stopMediaStream(camStream);
      return this.localHasVideo;
    }

    if (this.isScreenShare) {
      if (
        this.mixedAudioTrack &&
        this.micAudioTrack &&
        this.micAudioTrack.readyState === 'live' &&
        this.room
      ) {
        await this.room.replaceTrack(this.mixedAudioTrack, this.micAudioTrack).catch(() => {});
      }
      this.teardownScreenAudioMixer(true);
    }

    if (existingVideo) {
      this.localCallStream.removeTrack(existingVideo);
      existingVideo.stop();
    }
    this.localCallStream.addTrack(newTrack);
    this.localHasVideo = true;
    this.isScreenShare = false;
    if (this.room) {
      await this.room.addStream(this.localCallStream, {
        metadata: this.streamMetadata(),
      });
    }

    this.broadcastCallState();
    this.callbacks.onLocalStreamUpdated(
      this.localCallStream,
      this.localHasVideo,
      this.localAudioMuted,
      false
    );
    return this.localHasVideo;
  }

  public async switchCamera(): Promise<void> {
    if (!this.localCallStream || !this.localHasVideo || this.isScreenShare) return;
    const oldTrack = this.localCallStream.getVideoTracks()[0];
    if (!oldTrack) return;

    const oldSettings = oldTrack.getSettings?.() || {};
    const oldDeviceId = oldSettings.deviceId || '';
    const currentFacing: 'user' | 'environment' =
      oldSettings.facingMode === 'environment' || oldSettings.facingMode === 'user'
        ? oldSettings.facingMode
        : this.cameraFacingMode;
    const nextFacing: 'user' | 'environment' =
      currentFacing === 'user' ? 'environment' : 'user';

    // Android Camera2 HAL often refuses opening a second camera while the current track is active.
    this.localCallStream.removeTrack(oldTrack);
    oldTrack.stop();

    const tryAcquireNext = async (): Promise<MediaStream | null> => {
      try {
        return await navigator.mediaDevices.getUserMedia({
          video: this.buildCameraVideoConstraints({ facingMode: { exact: nextFacing } }),
        });
      } catch {
        // Fallback to enumerateDevices when exact facingMode is unavailable
      }
      try {
        const devices = (await navigator.mediaDevices.enumerateDevices()).filter(
          (d) => d.kind === 'videoinput'
        );
        const others = devices.filter((d) => d.deviceId && d.deviceId !== oldDeviceId);
        if (others.length > 0) {
          const wantRegex =
            nextFacing === 'environment'
              ? /(back|rear|environment|world|외부|후면)/i
              : /(front|user|selfie|face|전면)/i;
          const preferred = others.find((d) => wantRegex.test(d.label || '')) || others[0];
          return await navigator.mediaDevices.getUserMedia({
            video: this.buildCameraVideoConstraints({ deviceId: { exact: preferred.deviceId } }),
          });
        }
      } catch {
        // Device enumeration unavailable or denied
      }
      return null;
    };

    const publishVideoTrack = async (prevTrack: MediaStreamTrack, nextTrack: MediaStreamTrack) => {
      if (!this.localCallStream) return;
      this.localCallStream.addTrack(nextTrack);
      if (this.room) {
        try {
          await this.room.replaceTrack(prevTrack, nextTrack);
        } catch {
          await this.room.addStream(this.localCallStream, {
            metadata: this.streamMetadata(),
          });
        }
      }
      this.callbacks.onLocalStreamUpdated(
        this.localCallStream,
        this.localHasVideo,
        this.localAudioMuted,
        false
      );
    };

    const nextStream = await tryAcquireNext();
    const newTrack = nextStream?.getVideoTracks()[0] || null;
    if (!this.localCallStream || !newTrack) {
      if (nextStream) {
        for (const t of nextStream.getTracks()) t.stop();
      }
      if (this.localCallStream) {
        try {
          const rec = await navigator.mediaDevices.getUserMedia({
            video: this.buildCameraVideoConstraints(
              oldDeviceId ? { deviceId: { exact: oldDeviceId } } : { facingMode: currentFacing }
            ),
          });
          const recTrack = rec.getVideoTracks()[0];
          if (recTrack) {
            await publishVideoTrack(oldTrack, recTrack);
          }
        } catch {
          // ignore recovery failure
        }
      }
      throw new Error('Could not switch camera on this device.');
    }

    const newFacing = newTrack.getSettings?.().facingMode;
    this.cameraFacingMode =
      newFacing === 'environment' || newFacing === 'user' ? newFacing : nextFacing;
    await publishVideoTrack(oldTrack, newTrack);
  }

  public async toggleScreenShare(): Promise<boolean> {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      throw new Error('Screen sharing is not supported in this browser.');
    }
    const genAtStart = this.roomGen;
    if (!this.localCallStream) {
      await this.startCall({ video: false });
    }
    if (this.destroyed || this.roomGen !== genAtStart || !this.localCallStream) return false;

    const streamAtPrompt = this.localCallStream;
    const existingVideo = this.localCallStream.getVideoTracks()[0];
    if (!this.isScreenShare) {
      let disp: MediaStream;
      try {
        disp = await navigator.mediaDevices.getDisplayMedia({
          video: { width: { max: 1920 }, height: { max: 1080 }, frameRate: { ideal: 30, max: 30 } },
          audio: true,
        });
      } catch (err: any) {
        if (err?.name === 'NotAllowedError' || err?.name === 'AbortError') {
          throw err;
        }
        disp = await navigator.mediaDevices.getDisplayMedia({ video: true });
      }
      if (
        this.destroyed ||
        this.roomGen !== genAtStart ||
        this.localCallStream !== streamAtPrompt ||
        !this.localCallStream
      ) {
        this.stopMediaStream(disp);
        return false;
      }

      const dispTrack = disp.getVideoTracks()[0];
      const dispAudioTrack = disp.getAudioTracks()[0] || null;
      if (!dispTrack) {
        if (dispAudioTrack) {
          try {
            dispAudioTrack.stop();
          } catch {
            // ignore
          }
        }
        return false;
      }

      this.isScreenShare = true;
      this.localHasVideo = true;

      if (dispAudioTrack) {
        try {
          const ctx = new AudioContext();
          if (ctx.state === 'suspended') {
            await ctx.resume();
          }
          if (this.destroyed || this.localCallStream !== streamAtPrompt) {
            void ctx.close();
            this.stopMediaStream(disp);
            return false;
          }
          const dest = ctx.createMediaStreamDestination();
          const micTrack = this.micAudioTrack || this.localCallStream.getAudioTracks()[0] || null;
          this.micAudioTrack = micTrack;

          if (micTrack && micTrack.readyState === 'live') {
            const micSrc = ctx.createMediaStreamSource(new MediaStream([micTrack]));
            micSrc.connect(dest);
          }
          const scrSrc = ctx.createMediaStreamSource(new MediaStream([dispAudioTrack]));
          scrSrc.connect(dest);

          const mixedTrack = dest.stream.getAudioTracks()[0] || null;
          if (mixedTrack) {
            this.screenAudioTrack = dispAudioTrack;
            this.screenAudioCtx = ctx;
            this.mixedAudioTrack = mixedTrack;
            if (micTrack && this.room) {
              await this.room.replaceTrack(micTrack, mixedTrack).catch(() => {});
            }
            if (micTrack) {
              this.localCallStream.removeTrack(micTrack);
            }
            this.localCallStream.addTrack(mixedTrack);
          } else {
            void ctx.close();
            dispAudioTrack.stop();
          }
        } catch {
          try {
            dispAudioTrack.stop();
          } catch {
            // ignore
          }
        }
      }

      dispTrack.addEventListener('ended', () => {
        if (this.isScreenShare) {
          void this.stopScreenShare();
        }
      });

      if (existingVideo) {
        this.localCallStream.removeTrack(existingVideo);
        existingVideo.stop();
      }
      this.localCallStream.addTrack(dispTrack);
      if (this.room) {
        await this.room.addStream(this.localCallStream, {
          metadata: this.streamMetadata(),
        });
      }
      this.broadcastCallState();
      this.callbacks.onLocalStreamUpdated(
        this.localCallStream,
        true,
        this.localAudioMuted,
        true
      );
      return true;
    } else {
      await this.stopScreenShare();
      return false;
    }
  }

  private async stopScreenShare(): Promise<void> {
    if (!this.localCallStream) return;
    this.isScreenShare = false;
    if (
      this.mixedAudioTrack &&
      this.micAudioTrack &&
      this.micAudioTrack.readyState === 'live' &&
      this.room
    ) {
      await this.room.replaceTrack(this.mixedAudioTrack, this.micAudioTrack).catch(() => {});
    }
    this.teardownScreenAudioMixer(true);

    const track = this.localCallStream.getVideoTracks()[0];
    if (track) {
      this.localCallStream.removeTrack(track);
      track.stop();
    }
    this.localHasVideo = false;
    if (this.room) {
      await this.room.addStream(this.localCallStream, {
        metadata: this.streamMetadata(),
      });
    }
    this.broadcastCallState();
    this.callbacks.onLocalStreamUpdated(
      this.localCallStream,
      false,
      this.localAudioMuted,
      false
    );
  }

  public leaveCall(): void {
    this.teardownScreenAudioMixer(false);
    if (this.micAudioTrack) {
      try {
        this.micAudioTrack.stop();
      } catch {
        // ignore
      }
      this.micAudioTrack = null;
    }
    const stream = this.localCallStream;
    if (!stream) return;
    this.localCallStream = null;
    this.localHasVideo = false;
    this.localAudioMuted = false;
    this.localOutputMuted = false;
    this.isScreenShare = false;

    if (this.room) {
      try {
        this.room.removeStream(stream);
      } catch {
        // ignore
      }
    }
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // ignore
      }
    }
    void this.releaseWakeLock();
    this.broadcastCallState();
    this.callbacks.onLocalStreamUpdated(null, false, false, false);
  }

  private async acquireWakeLock(): Promise<void> {
    try {
      const wl = (navigator as any).wakeLock;
      if (wl?.request && !this.wakeLockSentinel) {
        this.wakeLockSentinel = await wl.request('screen');
        this.wakeLockSentinel.addEventListener?.('release', () => {
          this.wakeLockSentinel = null;
        });
      }
    } catch {
      // WakeLock unsupported or denied
    }
  }

  private async releaseWakeLock(): Promise<void> {
    try {
      if (this.wakeLockSentinel) {
        await this.wakeLockSentinel.release();
        this.wakeLockSentinel = null;
      }
    } catch {
      this.wakeLockSentinel = null;
    }
  }

  private broadcastLeaveSync(): void {
    try {
      this.sendPacketAll('LEAVE', {});
    } catch {
      // ignore
    }
  }

  private setPeerTyping(peerId: string, nickname: string): void {
    const existing = this.typingMap.get(peerId);
    if (existing) clearTimeout(existing.timer);
    const timer = window.setTimeout(() => {
      this.typingMap.delete(peerId);
      this.emitTypingChange();
    }, TYPING_SAFETY_TIMEOUT_MS);
    this.typingMap.set(peerId, { nickname, timer });
    this.emitTypingChange();
  }

  private clearPeerTyping(peerId: string): void {
    const existing = this.typingMap.get(peerId);
    if (existing) {
      clearTimeout(existing.timer);
      this.typingMap.delete(peerId);
      this.emitTypingChange();
    }
  }

  private clearAllTyping(): void {
    for (const info of this.typingMap.values()) {
      clearTimeout(info.timer);
    }
    this.typingMap.clear();
  }

  private emitSignalingState(): void {
    this.callbacks.onSignalingChange({
      status: this.signalingStatus,
    });
  }

  private emitPeersChange(): void {
    const list = Array.from(this.peers.values()).sort((a, b) =>
      a.nickname.localeCompare(b.nickname)
    );
    this.callbacks.onPeersChange(list);
  }

  private emitTypingChange(): void {
    const list = Array.from(this.typingMap.entries()).map(([peerId, info]) => ({
      peerId,
      nickname: info.nickname,
    }));
    this.callbacks.onTypingChange(list);
  }
}
