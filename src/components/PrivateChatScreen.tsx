/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  ArrowLeft,
  Send,
  Phone,
  Video,
  PhoneOff,
  Mic,
  MicOff,
  VideoOff,
  SwitchCamera,
  Shield,
  Check,
  CheckCheck,
  Clock,
  Sparkles,
  Plus,
} from 'lucide-react';
import { UserIdentity, FamilyMember, ChatMessage } from '../types.ts';
import {
  chitchatterFamilyBridge as connectionManager,
  ActiveCallSession,
} from '../networking/chitchatterFamilyBridge.ts';
import { notificationManager } from './NotificationContainer.tsx';
import {
  silenceIncomingCallRingtone,
  unlockIncomingCallRingtone,
} from '../services/incomingCallRingtone.ts';
import { Avatar } from './Avatar.tsx';
import { playMessage, unlockAudioEngine } from '../services/soundEffects.ts';
import {
  applyCallAudioVolumeToElement,
  subscribeAudioSettings,
} from '../services/audioSettings.ts';
import {
  createImageThumbnailDataUrl,
  validateAttachmentFile,
} from '../utils/mediaAttachmentUtils.ts';
import { ChatAttachmentContent } from './ChatAttachmentContent.tsx';
import { ImageLightboxModal } from './ImageLightboxModal.tsx';

interface PrivateChatScreenProps {
  myIdentity: UserIdentity;
  peer: FamilyMember;
  initialCallRequest?: {
    peerId: string;
    type: 'voice' | 'video';
    nonce: number;
  };
  onConsumeCallRequest?: () => void;
  onBack: () => void;
}

interface PrivateMessageRowProps {
  msg: ChatMessage;
  isMe: boolean;
  senderName: string;
  senderAvatar?: string;
  transferProgress?: number;
  onOpenImage: (msg: ChatMessage) => void;
}

const PrivateMessageRow: React.FC<PrivateMessageRowProps> = React.memo(
  ({ msg, isMe, senderName, senderAvatar, transferProgress, onOpenImage }) => {
    const hasAttachment = Boolean(
      msg.attachmentId ||
        msg.mediaUrl ||
        msg.mediaType === 'image' ||
        msg.mediaType === 'file'
    );

    return (
      <div
        className={`flex items-start gap-2.5 max-w-[85%] chat-row-optimized ${
          isMe ? 'ml-auto flex-row-reverse' : ''
        }`}
      >
        <Avatar
          name={senderName}
          avatarDataUrl={senderAvatar}
          className="w-9 h-9 text-sm border border-white/20 shrink-0"
          style={{
            backgroundColor: isMe ? 'rgba(var(--text-color), 0.2)' : 'rgba(0,0,0,0.3)',
            color: 'rgb(var(--text-color))',
          }}
        />

        <div className={`space-y-1 min-w-0 ${isMe ? 'items-end' : 'items-start'}`}>
          <div
            className={`p-3 px-4 rounded-3xl ${
              isMe ? 'rounded-tr-sm chat-bubble-me' : 'rounded-tl-sm chat-bubble-other'
            }`}
          >
            {hasAttachment ? (
              <ChatAttachmentContent
                message={msg}
                progress={transferProgress}
                onOpenImage={onOpenImage}
              />
            ) : (
              <p className="text-base leading-relaxed break-words">{msg.content}</p>
            )}
          </div>

          <div
            className={`flex items-center gap-1.5 text-[10px] opacity-60 px-2 ${
              isMe ? 'justify-end' : 'justify-start'
            }`}
          >
            <span>
              {new Date(msg.timestamp).toLocaleTimeString([], {
                hour: '2-digit',
                minute: '2-digit',
              })}
            </span>
            {isMe && (
              <span className="inline-flex items-center">
                {msg.status === 'sending' && <Clock className="w-3 h-3 animate-spin" />}
                {msg.status === 'queued' && <Clock className="w-3 h-3" />}
                {msg.status === 'sent' && <Check className="w-3 h-3 text-emerald-400" />}
                {msg.status === 'delivered' && (
                  <CheckCheck className="w-3.5 h-3.5 text-emerald-400" />
                )}
              </span>
            )}
          </div>
        </div>
      </div>
    );
  }
);

const PIP_WIDTH = 112; // w-28
const PIP_HEIGHT = 144; // h-36
const PIP_MARGIN = 12;

function hasLiveVideoTrack(stream: MediaStream | null): boolean {
  if (!stream || typeof stream.getVideoTracks !== 'function') return false;
  return stream
    .getVideoTracks()
    .some((t) => t.readyState === 'live' && t.enabled && !t.muted);
}

export const PrivateChatScreen: React.FC<PrivateChatScreenProps> = ({
  myIdentity,
  peer,
  initialCallRequest,
  onConsumeCallRequest,
  onBack,
}) => {
  const peerId = peer.memberId || peer.identityHash;
  const [livePeer, setLivePeer] = useState<FamilyMember>(peer);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [inputText, setInputText] = useState('');
  const [isConnected, setIsConnected] = useState(false);
  const [progressByMsgId, setProgressByMsgId] = useState<Record<string, number>>({});
  const [lightboxMessage, setLightboxMessage] = useState<ChatMessage | null>(null);
  const [isFlippingCamera, setIsFlippingCamera] = useState(false);
  const [hasRemoteVideo, setHasRemoteVideo] = useState(false);
  const [activeCall, setActiveCall] = useState<ActiveCallSession | null>(() => {
    const existing = connectionManager.getActiveCall();
    return existing && connectionManager.isSameMember(existing.peerId, peerId)
      ? existing
      : null;
  });

  useEffect(() => {
    setLivePeer(peer);
  }, [peer]);

  const localVideoRef = useRef<HTMLVideoElement>(null);
  const remoteVideoRef = useRef<HTMLVideoElement>(null);
  const remoteAudioRef = useRef<HTMLAudioElement>(null);
  const callOverlayRef = useRef<HTMLDivElement>(null);
  const pipContainerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const lastConsumedCallNonceRef = useRef<number | null>(null);

  // GPU-composited PiP position state (updated smoothly at 120 FPS without React re-renders)
  const pipPosRef = useRef<{ x: number; y: number } | null>(null);
  const pipDragRef = useRef<{
    pointerId: number;
    startClientX: number;
    startClientY: number;
    originX: number;
    originY: number;
  } | null>(null);
  const pipRafRef = useRef<number | null>(null);

  const clampPipPosition = useCallback((x: number, y: number) => {
    const overlayW =
      callOverlayRef.current?.clientWidth ||
      (typeof window !== 'undefined' ? window.innerWidth : 390);
    const overlayH =
      callOverlayRef.current?.clientHeight ||
      (typeof window !== 'undefined' ? window.innerHeight : 844);
    const maxX = Math.max(PIP_MARGIN, overlayW - PIP_WIDTH - PIP_MARGIN);
    const maxY = Math.max(PIP_MARGIN, overlayH - PIP_HEIGHT - PIP_MARGIN);
    return {
      x: Math.min(Math.max(PIP_MARGIN, x), maxX),
      y: Math.min(Math.max(PIP_MARGIN, y), maxY),
    };
  }, []);

  const applyPipTransform = useCallback((pos: { x: number; y: number }) => {
    if (pipContainerRef.current) {
      pipContainerRef.current.style.transform = `translate3d(${pos.x}px, ${pos.y}px, 0)`;
    }
  }, []);

  // Initialize & keep PiP window bounded across resizes while active
  useEffect(() => {
    if (!activeCall || activeCall.mediaType !== 'video') {
      pipPosRef.current = null;
      setHasRemoteVideo(false);
      return;
    }

    const placeInitial = () => {
      const overlayW =
        callOverlayRef.current?.clientWidth ||
        (typeof window !== 'undefined' ? window.innerWidth : 390);
      const overlayH =
        callOverlayRef.current?.clientHeight ||
        (typeof window !== 'undefined' ? window.innerHeight : 844);
      const current = pipPosRef.current ?? {
        x: overlayW - PIP_WIDTH - 16,
        y: overlayH - PIP_HEIGHT - 136,
      };
      const clamped = clampPipPosition(current.x, current.y);
      pipPosRef.current = clamped;
      applyPipTransform(clamped);
    };

    const rafId = requestAnimationFrame(placeInitial);
    window.addEventListener('resize', placeInitial, { passive: true });
    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', placeInitial);
      if (pipRafRef.current !== null) {
        cancelAnimationFrame(pipRafRef.current);
        pipRafRef.current = null;
      }
    };
  }, [activeCall?.callId, activeCall?.mediaType, clampPipPosition, applyPipTransform]);

  const handlePipPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pipContainerRef.current) return;
    e.stopPropagation();
    pipContainerRef.current.setPointerCapture(e.pointerId);
    const base = pipPosRef.current ?? { x: PIP_MARGIN, y: PIP_MARGIN };
    pipDragRef.current = {
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      originX: base.x,
      originY: base.y,
    };
  };

  const handlePipPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = pipDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const nextX = drag.originX + (e.clientX - drag.startClientX);
    const nextY = drag.originY + (e.clientY - drag.startClientY);
    const clamped = clampPipPosition(nextX, nextY);
    pipPosRef.current = clamped;

    if (pipRafRef.current === null) {
      pipRafRef.current = requestAnimationFrame(() => {
        pipRafRef.current = null;
        if (pipPosRef.current) {
          applyPipTransform(pipPosRef.current);
        }
      });
    }
  };

  const handlePipPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = pipDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    pipDragRef.current = null;
    try {
      pipContainerRef.current?.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore if pointer already released
    }
  };

  const attachLocalPreview = useCallback(() => {
    const stream = connectionManager.getLocalStream();
    if (stream && localVideoRef.current) {
      if (localVideoRef.current.srcObject !== stream) {
        localVideoRef.current.srcObject = stream;
      }
      void localVideoRef.current.play().catch(() => {});
    }
  }, []);

  const syncRemoteCallVolume = useCallback(() => {
    // Mute the visual <video> tag so audio plays strictly once via remoteAudioRef at callsVolume
    if (remoteVideoRef.current) {
      remoteVideoRef.current.muted = true;
    }
    applyCallAudioVolumeToElement(remoteAudioRef.current);
  }, []);

  const refreshRemoteVideoPresence = useCallback((stream: MediaStream | null) => {
    const videoEl = remoteVideoRef.current;
    const elHasFrames = Boolean(videoEl && videoEl.videoWidth > 0 && videoEl.readyState >= 2);
    setHasRemoteVideo(hasLiveVideoTrack(stream) || elHasFrames);
  }, []);

  const attachRemoteMedia = useCallback(
    (stream: MediaStream | null) => {
      if (!stream) return;
      if (remoteVideoRef.current && remoteVideoRef.current.srcObject !== stream) {
        remoteVideoRef.current.srcObject = stream;
      }
      if (remoteAudioRef.current && remoteAudioRef.current.srcObject !== stream) {
        remoteAudioRef.current.srcObject = stream;
      }
      syncRemoteCallVolume();
      refreshRemoteVideoPresence(stream);
      void remoteVideoRef.current?.play().catch(() => {});
      void remoteAudioRef.current?.play().catch(() => {});
    },
    [syncRemoteCallVolume, refreshRemoteVideoPresence]
  );

  // Monitor remote MediaStream video track mute/unmute/ended states cleanly
  useEffect(() => {
    if (!activeCall || activeCall.mediaType !== 'video') {
      setHasRemoteVideo(false);
      return;
    }
    const remote = connectionManager.getRemoteStream();
    refreshRemoteVideoPresence(remote);
    if (!remote) return;

    const handleTrackChange = () => refreshRemoteVideoPresence(remote);
    const tracks = remote.getVideoTracks();
    for (const track of tracks) {
      track.addEventListener('unmute', handleTrackChange);
      track.addEventListener('mute', handleTrackChange);
      track.addEventListener('ended', handleTrackChange);
    }
    return () => {
      for (const track of tracks) {
        track.removeEventListener('unmute', handleTrackChange);
        track.removeEventListener('mute', handleTrackChange);
        track.removeEventListener('ended', handleTrackChange);
      }
    };
  }, [activeCall?.callId, activeCall?.state, activeCall?.mediaType, refreshRemoteVideoPresence]);

  useEffect(() => {
    connectionManager.promoteToActiveChat(peerId);

    connectionManager.getConversationMessages(peerId).then((history) => {
      setMessages(history);
      scrollToBottom();
    });

    setIsConnected(connectionManager.isConnected(peerId));
    const currentCall = connectionManager.getActiveCall();
    if (currentCall && connectionManager.isSameMember(currentCall.peerId, peerId)) {
      setActiveCall(currentCall);
      attachLocalPreview();
      attachRemoteMedia(connectionManager.getRemoteStream());
    }

    const unsubMsg = connectionManager.onMessage((msg) => {
      if (
        connectionManager.isSameMember(msg.chatId, peerId) ||
        connectionManager.isSameMember(msg.senderId, peerId)
      ) {
        let isNewIncoming = false;
        setMessages((prev) => {
          const idx = prev.findIndex((m) => m.id === msg.id);
          if (idx >= 0) {
            const copy = [...prev];
            copy[idx] = { ...copy[idx], status: msg.status };
            return copy;
          }
          const hasRenderablePayload = Boolean(
            msg.content ||
              msg.attachmentId ||
              msg.mediaUrl ||
              msg.mediaType === 'image' ||
              msg.mediaType === 'file'
          );
          if (!hasRenderablePayload) return prev;
          if (!connectionManager.isSelfId(msg.senderId)) {
            isNewIncoming = true;
          }
          return [...prev, msg];
        });
        if (
          isNewIncoming &&
          typeof document !== 'undefined' &&
          document.visibilityState === 'visible'
        ) {
          playMessage('received');
        }
        scrollToBottom();
      }
    });

    const unsubState = connectionManager.onConnectionState((cbPeerId, state) => {
      if (connectionManager.isSameMember(cbPeerId, peerId)) {
        setIsConnected(state === 'connected');
      }
    });

    const unsubStatus = connectionManager.onMessageStatusChange((update) => {
      setMessages((prev) =>
        prev.map((m) => (m.id === update.messageId ? { ...m, status: update.status } : m))
      );
    });

    const unsubTrack = connectionManager.onTrack((cbPeerId, stream) => {
      if (connectionManager.isSameMember(cbPeerId, peerId)) {
        attachRemoteMedia(stream);
      }
    });

    const unsubCallState = connectionManager.onCallStateChange((call) => {
      if (!connectionManager.isSameMember(call.peerId, peerId)) return;
      if (call.state === 'connected') {
        setActiveCall(call);
        attachLocalPreview();
        attachRemoteMedia(connectionManager.getRemoteStream());
        notificationManager.show(
          `Connected ${call.mediaType} call with ${peer.firstName}`,
          'success'
        );
      } else if (
        call.state === 'ringing_outgoing' ||
        call.state === 'ringing_incoming' ||
        call.state === 'connecting'
      ) {
        setActiveCall(call);
        attachLocalPreview();
      } else {
        setActiveCall(null);
        setHasRemoteVideo(false);
        if (call.state === 'rejected') {
          notificationManager.show(call.errorReason || 'Call declined', 'info');
        } else if (call.state === 'failed') {
          notificationManager.show(
            call.errorReason || 'Call connection failed',
            'error'
          );
        }
      }
    });

    const handleMemberUpdated = (e: Event) => {
      const updated = (e as CustomEvent<FamilyMember>).detail;
      if (
        updated &&
        connectionManager.isSameMember(updated.memberId || updated.identityHash, peerId)
      ) {
        setLivePeer(updated);
      }
    };

    const handleMediaProgress = (e: Event) => {
      const detail = (
        e as CustomEvent<{ messageId: string; chatId: string; progress: number }>
      ).detail;
      if (detail && detail.messageId) {
        setProgressByMsgId((prev) => {
          if (prev[detail.messageId] === detail.progress) return prev;
          return { ...prev, [detail.messageId]: detail.progress };
        });
      }
    };

    connectionManager.addEventListener('member_updated', handleMemberUpdated);
    connectionManager.addEventListener('media_transfer_progress', handleMediaProgress);

    return () => {
      unsubMsg();
      unsubState();
      unsubStatus();
      unsubTrack();
      unsubCallState();
      connectionManager.removeEventListener('member_updated', handleMemberUpdated);
      connectionManager.removeEventListener('media_transfer_progress', handleMediaProgress);
      connectionManager.demoteFromActiveChat(peerId);
    };
  }, [peerId, peer.firstName, attachLocalPreview, attachRemoteMedia]);

  useEffect(() => {
    if (activeCall) {
      attachLocalPreview();
      attachRemoteMedia(connectionManager.getRemoteStream());
      syncRemoteCallVolume();
    }
  }, [activeCall, attachLocalPreview, attachRemoteMedia, syncRemoteCallVolume]);

  useEffect(() => {
    return subscribeAudioSettings((next) => {
      if (remoteVideoRef.current) {
        remoteVideoRef.current.muted = true;
      }
      applyCallAudioVolumeToElement(remoteAudioRef.current, next);
    });
  }, []);

  useEffect(() => {
    if (
      initialCallRequest &&
      initialCallRequest.nonce !== lastConsumedCallNonceRef.current
    ) {
      lastConsumedCallNonceRef.current = initialCallRequest.nonce;
      onConsumeCallRequest?.();
      void startCall(initialCallRequest.type);
    }
  }, [initialCallRequest]);

  const scrollToBottom = () => {
    setTimeout(() => {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }, 50);
  };

  const isSendingRef = useRef(false);

  const handleSend = async () => {
    if (isSendingRef.current) return;
    const text = inputText.trim();
    if (!text) return;

    isSendingRef.current = true;
    setInputText('');

    try {
      const sentMsg = await connectionManager.sendDirectMessage(peerId, text);
      playMessage('sent');
      setMessages((prev) => {
        if (prev.some((m) => m.id === sentMsg.id)) return prev;
        return [...prev, sentMsg];
      });
      scrollToBottom();
    } catch (err) {
      notificationManager.show(
        err instanceof Error ? err.message : 'Failed to send private message',
        'error'
      );
    } finally {
      setTimeout(() => {
        isSendingRef.current = false;
      }, 250);
    }
  };

  const handleAttachmentSelected = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    const validationError = validateAttachmentFile(file, { imageOnly: false });
    if (validationError) {
      notificationManager.show(validationError, 'error');
      return;
    }

    try {
      const thumbnailDataUrl = file.type.startsWith('image/')
        ? await createImageThumbnailDataUrl(file)
        : undefined;
      const sentMsg = await connectionManager.sendDirectAttachment(peerId, file, {
        fileName: file.name,
        thumbnailDataUrl,
      });
      playMessage('sent');
      setMessages((prev) => {
        if (prev.some((m) => m.id === sentMsg.id)) return prev;
        return [...prev, sentMsg];
      });
      scrollToBottom();
    } catch (err) {
      notificationManager.show(
        err instanceof Error ? err.message : 'Failed to send attachment',
        'error'
      );
    }
  };

  // --- Authenticated Target-Scoped WebRTC Audio / Video Call Initiation ---
  const startCall = async (type: 'voice' | 'video') => {
    // Unlock audio synchronously within user click gesture before async getUserMedia
    void unlockAudioEngine();
    void unlockIncomingCallRingtone();

    if (!connectionManager.isConnected(peerId)) {
      notificationManager.show(
        `Cannot start ${type} call: ${peer.firstName} is offline or unauthenticated`,
        'error'
      );
      return;
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: type === 'video' ? { facingMode: { ideal: 'user' } } : false,
      });
    } catch {
      notificationManager.show(
        'Microphone or camera access denied or unavailable',
        'error'
      );
      return;
    }

    try {
      const callSession = await connectionManager.startCall(
        peerId,
        type === 'voice' ? 'audio' : 'video',
        stream
      );
      setActiveCall(callSession);
      if (localVideoRef.current) {
        localVideoRef.current.srcObject = stream;
      }
    } catch (err) {
      stream.getTracks().forEach((t) => t.stop());
      setActiveCall(null);
      notificationManager.show(
        err instanceof Error ? err.message : 'Failed to initiate call',
        'error'
      );
    }
  };

  const answerIncomingCall = async () => {
    if (!activeCall || activeCall.state !== 'ringing_incoming') return;
    void unlockAudioEngine();
    silenceIncomingCallRingtone(activeCall.callId);
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: activeCall.mediaType === 'video' ? { facingMode: { ideal: 'user' } } : false,
      });
    } catch {
      notificationManager.show(
        'Microphone or camera permission required to answer call',
        'error'
      );
      await connectionManager.rejectCall(
        activeCall.callId,
        'Media permission denied'
      );
      setActiveCall(null);
      return;
    }

    try {
      const accepted = await connectionManager.acceptCall(activeCall.callId, stream);
      setActiveCall(accepted);
      if (localVideoRef.current) {
        localVideoRef.current.srcObject = stream;
      }
    } catch (err) {
      stream.getTracks().forEach((t) => t.stop());
      setActiveCall(null);
      notificationManager.show(
        err instanceof Error ? err.message : 'Failed to answer call',
        'error'
      );
    }
  };

  const declineIncomingCall = async () => {
    if (!activeCall) return;
    silenceIncomingCallRingtone(activeCall.callId);
    await connectionManager.rejectCall(activeCall.callId);
    setActiveCall(null);
  };

  const endCall = async () => {
    await connectionManager.endCall(activeCall?.callId);
    setActiveCall(null);
  };

  const toggleMute = () => {
    connectionManager.toggleMute();
  };

  const toggleVideo = () => {
    connectionManager.toggleVideo();
  };

  const handleFlipCamera = async () => {
    if (isFlippingCamera) return;
    setIsFlippingCamera(true);
    try {
      await connectionManager.switchCamera();
      attachLocalPreview();
    } catch (err) {
      notificationManager.show(
        err instanceof Error ? err.message : 'Unable to switch camera',
        'error'
      );
    } finally {
      setIsFlippingCamera(false);
    }
  };

  const handleOpenImage = useCallback((msg: ChatMessage) => {
    setLightboxMessage(msg);
  }, []);

  return (
    <div
      className="h-screen flex flex-col font-publicSans"
      style={{ backgroundColor: 'var(--bg-color)', color: 'rgb(var(--text-color))' }}
    >
      {/* Header */}
      <header
        className="flex items-center justify-between p-4 border-b border-white/15 sticky top-0 z-10"
        style={{ backgroundColor: 'var(--bg-color)' }}
      >
        <button
          onClick={onBack}
          className="p-2 min-w-[44px] min-h-[44px] flex items-center justify-center rounded-full hover:bg-white/10 transition-colors"
          aria-label="Back"
        >
          <ArrowLeft className="w-6 h-6" />
        </button>

        <div className="flex flex-col items-center">
          <h1 className="font-bold text-xl font-display tracking-tight">
            {livePeer.firstName} {livePeer.lastName}
          </h1>
          <div className="flex items-center gap-1.5 mt-0.5">
            <span
              className={`w-2 h-2 rounded-full ${
                isConnected
                  ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.7)]'
                  : 'bg-amber-400 animate-pulse'
              }`}
            />
            <span className="text-[10px] font-bold uppercase tracking-wider opacity-75">
              {isConnected ? 'Direct WebRTC' : 'Offline / Sender Outbox'}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-1">
          <button
            onClick={() => void startCall('voice')}
            className="p-2 min-w-[44px] min-h-[44px] flex items-center justify-center rounded-full hover:bg-white/10 transition-colors"
            title="Start Voice Call"
            aria-label="Start Voice Call"
          >
            <Phone className="w-5 h-5" />
          </button>
          <button
            onClick={() => void startCall('video')}
            className="p-2 min-w-[44px] min-h-[44px] flex items-center justify-center rounded-full hover:bg-white/10 transition-colors"
            title="Start Video Call"
            aria-label="Start Video Call"
          >
            <Video className="w-5 h-5" />
          </button>
        </div>
      </header>

      {/* Messages */}
      <main className="flex-1 overflow-y-auto p-4 space-y-4 max-w-2xl w-full mx-auto scroll-smooth">
        <div className="text-center py-2">
          <span className="text-[10px] font-bold uppercase tracking-widest px-3 py-1 rounded-full bg-black/20 coal-card border border-white/10 opacity-70 flex items-center justify-center gap-1.5 w-fit mx-auto">
            <Shield className="w-3 h-3 text-emerald-400" />
            End-to-End Encrypted (TweetNaCl Curve25519)
          </span>
        </div>

        {messages.length === 0 ? (
          <div className="h-64 flex flex-col items-center justify-center text-center opacity-60 space-y-2">
            <Shield className="w-12 h-12 stroke-[1.5]" />
            <p className="text-base font-medium">Encrypted Line Ready</p>
            <p className="text-xs max-w-xs">
              Direct peer-to-peer messaging with {peer.firstName}. No intermediaries.
            </p>
          </div>
        ) : (
          messages.map((msg) => {
            const isMe = connectionManager.isSelfId(msg.senderId);
            return (
              <PrivateMessageRow
                key={msg.id}
                msg={msg}
                isMe={isMe}
                senderName={isMe ? myIdentity.firstName : livePeer.firstName}
                senderAvatar={isMe ? myIdentity.avatarDataUrl : livePeer.avatarDataUrl}
                transferProgress={progressByMsgId[msg.id]}
                onOpenImage={handleOpenImage}
              />
            );
          })
        )}
        <div ref={messagesEndRef} />
      </main>

      {/* Input */}
      <footer
        className="p-3 border-t border-white/15"
        style={{ backgroundColor: 'var(--bg-color)' }}
      >
        <input
          ref={fileInputRef}
          type="file"
          className="hidden"
          onChange={(e) => void handleAttachmentSelected(e)}
        />
        <div className="max-w-2xl mx-auto flex items-center gap-2">
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-full bg-black/25 coal-card border-2 border-white/20 hover:border-white/50 flex items-center justify-center shrink-0 transition-colors"
            title="Share Picture or File (up to 250 MB)"
            aria-label="Share Picture or File"
          >
            <Plus className="w-5 h-5" />
          </button>

          <input
            className="flex-1 bg-black/25 coal-card border-2 border-white/20 rounded-full py-3 px-5 text-base placeholder:opacity-40 focus:outline-none focus:border-white/50 transition-colors"
            placeholder={`Secure message to ${livePeer.firstName}...`}
            type="text"
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                e.stopPropagation();
                handleSend();
              }
            }}
          />

          <button
            type="button"
            onClick={(e) => {
              e.preventDefault();
              handleSend();
            }}
            disabled={!inputText.trim()}
            className={`w-12 h-12 min-w-[48px] min-h-[48px] rounded-full flex items-center justify-center shadow-lg transition-all btn-uniform shrink-0 ${
              !inputText.trim() ? 'opacity-40 cursor-not-allowed' : ''
            }`}
            style={{
              backgroundColor: 'var(--bubble-me-bg)',
              color: 'var(--bubble-me-text)',
            }}
            aria-label="Send Message"
          >
            <Send className="w-5 h-5 ml-0.5" />
          </button>
        </div>
      </footer>

      {/* Real Authenticated Audio / Video Call Overlay */}
      {activeCall && (
        <div
          ref={callOverlayRef}
          className="fixed inset-0 z-50 bg-black/95 flex flex-col items-center justify-between py-10 px-6 text-white font-publicSans overflow-hidden"
        >
          <audio ref={remoteAudioRef} autoPlay playsInline className="hidden" />

          {/* Call Header */}
          <div className="text-center space-y-2 mt-2 z-10 pointer-events-none">
            <span className="text-xs uppercase tracking-widest font-bold px-3 py-1 rounded-full bg-white/10 border border-white/20">
              P2P {activeCall.mediaType.toUpperCase()} CALL
            </span>
            <h2 className="text-3xl font-bold font-display mt-3">
              {livePeer.firstName} {livePeer.lastName}
            </h2>
            <p className="text-sm opacity-60">
              {activeCall.state === 'ringing_outgoing'
                ? 'Ringing secure line...'
                : activeCall.state === 'ringing_incoming'
                ? `Incoming ${activeCall.mediaType} call...`
                : activeCall.state === 'connecting'
                ? 'Establishing WebRTC media...'
                : 'Call Connected (Direct WebRTC)'}
            </p>
          </div>

          {/* Video Streams / Avatar Centerpiece */}
          <div className="relative w-full max-w-sm aspect-square my-auto flex items-center justify-center">
            {activeCall.mediaType === 'video' ? (
              <div className="w-full h-full relative rounded-3xl overflow-hidden bg-stone-900 border-2 border-white/20 soft-picture-shadow flex items-center justify-center">
                {/* Remote Video Track (muted so audio flows cleanly via remoteAudioRef) */}
                <video
                  ref={remoteVideoRef}
                  autoPlay
                  playsInline
                  muted
                  onLoadedData={() =>
                    refreshRemoteVideoPresence(connectionManager.getRemoteStream())
                  }
                  onPlaying={() => setHasRemoteVideo(true)}
                  onResize={() =>
                    refreshRemoteVideoPresence(connectionManager.getRemoteStream())
                  }
                  onEmptied={() => setHasRemoteVideo(false)}
                  className="w-full h-full object-cover"
                />

                {/* Fallback avatar strictly when no live remote video frames are active */}
                {!hasRemoteVideo && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none opacity-45">
                    <Avatar
                      name={livePeer.firstName}
                      avatarDataUrl={livePeer.avatarDataUrl}
                      className="w-24 h-24 bg-white/20 text-4xl"
                    />
                  </div>
                )}
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center">
                <div className="relative">
                  <Avatar
                    name={livePeer.firstName}
                    avatarDataUrl={livePeer.avatarDataUrl}
                    className="w-36 h-36 bg-stone-800 border-4 border-white/30 text-5xl"
                  />
                  <span className="absolute bottom-1 right-1 w-6 h-6 rounded-full bg-emerald-400 border-2 border-stone-900" />
                </div>
                <div className="flex items-center gap-2 mt-6">
                  <Sparkles className="w-4 h-4 text-emerald-400 animate-pulse" />
                  <span className="text-xs uppercase tracking-widest font-semibold opacity-70">
                    DTLS-SRTP Encrypted Media
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* Freely Movable Self-Preview Video Window anywhere inside call screen */}
          {activeCall.mediaType === 'video' && (
            <div
              ref={pipContainerRef}
              onPointerDown={handlePipPointerDown}
              onPointerMove={handlePipPointerMove}
              onPointerUp={handlePipPointerUp}
              onPointerCancel={handlePipPointerUp}
              className="fixed top-0 left-0 z-20 w-28 h-36 rounded-2xl overflow-hidden bg-black/70 border-2 border-white/45 soft-picture-shadow touch-none select-none cursor-grab active:cursor-grabbing will-change-transform"
              style={{ transform: 'translate3d(16px, 16px, 0)' }}
              aria-label="Drag to move your camera preview"
            >
              <video
                ref={localVideoRef}
                autoPlay
                playsInline
                muted
                className={`w-full h-full object-cover pointer-events-none ${
                  (activeCall.facingMode ?? 'user') === 'user' ? 'scale-x-[-1]' : ''
                }`}
              />
            </div>
          )}

          {/* Call Controls */}
          {activeCall.state === 'ringing_incoming' ? (
            <div className="flex items-center gap-8 mb-4 z-10">
              <button
                onClick={() => void declineIncomingCall()}
                className="w-20 h-20 rounded-full bg-red-600 hover:bg-red-500 flex items-center justify-center shadow-2xl transition-transform active:scale-95"
                title="Decline Call"
                aria-label="Decline Call"
              >
                <PhoneOff className="w-9 h-9" />
              </button>

              <button
                onClick={() => void answerIncomingCall()}
                className="w-20 h-20 rounded-full bg-emerald-600 hover:bg-emerald-500 flex items-center justify-center shadow-2xl transition-transform active:scale-95"
                title="Answer Call"
                aria-label="Answer Call"
              >
                {activeCall.mediaType === 'video' ? (
                  <Video className="w-9 h-9" />
                ) : (
                  <Phone className="w-9 h-9" />
                )}
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-4 sm:gap-6 mb-4 z-10">
              <button
                onClick={toggleMute}
                className={`w-14 h-14 rounded-full flex items-center justify-center border-2 border-white/20 shadow-xl transition-transform active:scale-95 ${
                  activeCall.muted ? 'bg-red-500/80' : 'bg-white/10 hover:bg-white/20'
                }`}
                title="Mute / Unmute"
                aria-label="Mute or Unmute Microphone"
              >
                {activeCall.muted ? <MicOff className="w-6 h-6" /> : <Mic className="w-6 h-6" />}
              </button>

              <button
                onClick={() => void endCall()}
                className="w-20 h-20 rounded-full bg-red-600 hover:bg-red-500 flex items-center justify-center shadow-2xl transition-transform active:scale-95"
                title="End Call"
                aria-label="End Call"
              >
                <PhoneOff className="w-9 h-9" />
              </button>

              {activeCall.mediaType === 'video' && (
                <>
                  <button
                    onClick={toggleVideo}
                    className={`w-14 h-14 rounded-full flex items-center justify-center border-2 border-white/20 shadow-xl transition-transform active:scale-95 ${
                      !activeCall.videoEnabled ? 'bg-red-500/80' : 'bg-white/10 hover:bg-white/20'
                    }`}
                    title="Toggle Video"
                    aria-label="Toggle Camera Video"
                  >
                    {!activeCall.videoEnabled ? (
                      <VideoOff className="w-6 h-6" />
                    ) : (
                      <Video className="w-6 h-6" />
                    )}
                  </button>

                  <button
                    onClick={() => void handleFlipCamera()}
                    disabled={isFlippingCamera}
                    className={`w-14 h-14 rounded-full flex items-center justify-center border-2 border-white/20 shadow-xl transition-transform active:scale-95 ${
                      isFlippingCamera ? 'opacity-60' : 'bg-white/10 hover:bg-white/20'
                    }`}
                    title="Flip Camera (Front / Rear)"
                    aria-label="Flip Camera"
                  >
                    <SwitchCamera className="w-6 h-6" />
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* Full-Screen Image Viewer */}
      {lightboxMessage && (
        <ImageLightboxModal
          message={lightboxMessage}
          onClose={() => setLightboxMessage(null)}
        />
      )}
    </div>
  );
};

