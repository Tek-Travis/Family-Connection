/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  ArrowLeft,
  Send,
  Users,
  Shield,
  Check,
  CheckCheck,
  Clock,
  Plus,
} from 'lucide-react';
import { UserIdentity, ChatMessage, FamilyMember } from '../types.ts';
import { storageManager } from '../storage/indexedDB.ts';
import { chitchatterFamilyBridge as connectionManager } from '../networking/chitchatterFamilyBridge.ts';
import { Avatar } from './Avatar.tsx';
import { playMessage } from '../services/soundEffects.ts';
import { notificationManager } from './NotificationContainer.tsx';
import {
  createImageThumbnailDataUrl,
  validateAttachmentFile,
} from '../utils/mediaAttachmentUtils.ts';
import { ChatAttachmentContent } from './ChatAttachmentContent.tsx';
import { ImageLightboxModal } from './ImageLightboxModal.tsx';

interface GroupChatScreenProps {
  myIdentity: UserIdentity;
  familyMembers: FamilyMember[];
  onBack: () => void;
}

interface GroupMessageRowProps {
  msg: ChatMessage;
  isMe: boolean;
  senderDisplayName: string;
  avatarName: string;
  avatarDataUrl?: string;
  transferProgress?: number;
  onOpenImage: (msg: ChatMessage) => void;
}

const GroupMessageRow: React.FC<GroupMessageRowProps> = React.memo(
  ({
    msg,
    isMe,
    senderDisplayName,
    avatarName,
    avatarDataUrl,
    transferProgress,
    onOpenImage,
  }) => {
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
          name={avatarName}
          avatarDataUrl={avatarDataUrl}
          className="w-9 h-9 text-sm border border-white/20 shrink-0"
          style={{
            backgroundColor: isMe ? 'rgba(var(--text-color), 0.2)' : 'rgba(0,0,0,0.3)',
            color: 'rgb(var(--text-color))',
          }}
        />

        <div className={`space-y-1 min-w-0 ${isMe ? 'items-end' : 'items-start'}`}>
          {!isMe && (
            <span className="text-[11px] font-bold opacity-75 ml-2 block">
              {senderDisplayName}
            </span>
          )}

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

export const GroupChatScreen: React.FC<GroupChatScreenProps> = ({
  myIdentity,
  familyMembers,
  onBack,
}) => {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [inputText, setInputText] = useState('');
  const [peerCount, setPeerCount] = useState(0);
  const [isConnected, setIsConnected] = useState(true);
  const [progressByMsgId, setProgressByMsgId] = useState<Record<string, number>>({});
  const [lightboxMessage, setLightboxMessage] = useState<ChatMessage | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    storageManager.getMessages('global').then((history) => {
      setMessages(history);
      scrollToBottom();
    });

    const updatePresenceAndPeers = () => {
      const activeMembers = familyMembers.filter(
        (m) =>
          !connectionManager.isSelfId(m.memberId || m.identityHash) &&
          connectionManager.getPresence(m.memberId || m.identityHash) === 'online'
      );
      setPeerCount(activeMembers.length);
      setIsConnected(
        connectionManager.getGroupMeetingState() === 'CONNECTED' || activeMembers.length > 0
      );
    };

    updatePresenceAndPeers();

    const handleGroupMsg = (e: Event) => {
      const custom = e as CustomEvent<ChatMessage>;
      const msg = custom.detail;
      if (msg && msg.chatId === 'global') {
        let isNew = false;
        setMessages((prev) => {
          if (prev.some((m) => m.id === msg.id)) return prev;
          isNew = true;
          return [...prev, msg];
        });
        if (
          isNew &&
          !connectionManager.isSelfId(msg.senderId) &&
          typeof document !== 'undefined' &&
          document.visibilityState === 'visible'
        ) {
          playMessage('received');
        }
        scrollToBottom();
      }
    };

    const handlePresence = () => {
      updatePresenceAndPeers();
    };

    const handleMediaProgress = (e: Event) => {
      const detail = (
        e as CustomEvent<{ messageId: string; chatId: string; progress: number }>
      ).detail;
      if (detail && detail.messageId && detail.chatId === 'global') {
        setProgressByMsgId((prev) => {
          if (prev[detail.messageId] === detail.progress) return prev;
          return { ...prev, [detail.messageId]: detail.progress };
        });
      }
    };

    connectionManager.addEventListener('group_message_received', handleGroupMsg);
    connectionManager.addEventListener('group_state_change', handlePresence);
    connectionManager.addEventListener('presence_change', handlePresence);
    connectionManager.addEventListener('member_added', handlePresence);
    connectionManager.addEventListener('member_updated', handlePresence);
    connectionManager.addEventListener('media_transfer_progress', handleMediaProgress);

    const interval = setInterval(updatePresenceAndPeers, 3000);

    return () => {
      connectionManager.removeEventListener('group_message_received', handleGroupMsg);
      connectionManager.removeEventListener('group_state_change', handlePresence);
      connectionManager.removeEventListener('presence_change', handlePresence);
      connectionManager.removeEventListener('member_added', handlePresence);
      connectionManager.removeEventListener('member_updated', handlePresence);
      connectionManager.removeEventListener('media_transfer_progress', handleMediaProgress);
      clearInterval(interval);
    };
  }, [familyMembers, myIdentity.identityHash, myIdentity.memberId]);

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
      const sentMsg = await connectionManager.sendGroupMessage('global', text);
      playMessage('sent');
      setMessages((prev) => {
        if (prev.some((m) => m.id === sentMsg.id)) return prev;
        return [...prev, sentMsg];
      });
      scrollToBottom();
    } catch (err) {
      notificationManager.show(
        err instanceof Error ? err.message : 'Failed to send group message',
        'error'
      );
    } finally {
      setTimeout(() => {
        isSendingRef.current = false;
      }, 250);
    }
  };

  const handleImageSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    const validationError = validateAttachmentFile(file, { imageOnly: true });
    if (validationError) {
      notificationManager.show(validationError, 'error');
      return;
    }

    try {
      const thumbnailDataUrl = await createImageThumbnailDataUrl(file);
      const sentMsg = await connectionManager.sendGroupAttachment('global', file, {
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
        err instanceof Error ? err.message : 'Failed to share picture',
        'error'
      );
    }
  };

  const getMemberRecord = (senderId: string): FamilyMember | undefined => {
    return (
      familyMembers.find((m) =>
        connectionManager.isSameMember(m.memberId || m.identityHash, senderId)
      ) ||
      connectionManager
        .getMembers()
        .find((m) => connectionManager.isSameMember(m.memberId || m.identityHash, senderId))
    );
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
          <h1 className="font-bold text-xl font-display tracking-tight">Family Group</h1>
          <div className="flex items-center gap-1.5 mt-0.5">
            <span
              className={`w-2 h-2 rounded-full ${
                peerCount > 0 ? 'bg-emerald-400' : isConnected ? 'bg-amber-400' : 'bg-red-500'
              }`}
            />
            <span className="text-[10px] font-bold uppercase tracking-wider opacity-75">
              {peerCount > 0
                ? `${peerCount} Peer${peerCount === 1 ? '' : 's'} Online`
                : isConnected
                ? 'Mesh Waiting for Peers'
                : 'Offline'}
            </span>
          </div>
        </div>

        <div className="w-10 flex items-center justify-end">
          <span title="Encrypted Group Mesh">
            <Shield className="w-5 h-5 opacity-60" />
          </span>
        </div>
      </header>

      {/* Message Feed */}
      <main className="flex-1 overflow-y-auto p-4 space-y-4 max-w-2xl w-full mx-auto scroll-smooth">
        <div className="text-center py-2">
          <span className="text-[10px] font-bold uppercase tracking-widest px-3 py-1 rounded-full bg-black/20 coal-card border border-white/10 opacity-70">
            Decentralized Family Group Mesh
          </span>
        </div>

        {messages.length === 0 ? (
          <div className="h-64 flex flex-col items-center justify-center text-center opacity-60 space-y-2">
            <Users className="w-12 h-12 stroke-[1.5]" />
            <p className="text-base font-medium">Welcome to your family chat</p>
            <p className="text-xs max-w-xs">
              Messages and pictures broadcast peer-to-peer to all connected family members.
            </p>
          </div>
        ) : (
          messages.map((msg) => {
            const isMe = connectionManager.isSelfId(msg.senderId);
            const senderMember = isMe ? undefined : getMemberRecord(msg.senderId);
            const senderDisplayName = isMe
              ? 'You'
              : senderMember
              ? `${senderMember.firstName} ${senderMember.lastName}`
              : msg.senderName || 'Family Member';

            return (
              <GroupMessageRow
                key={msg.id}
                msg={msg}
                isMe={isMe}
                senderDisplayName={senderDisplayName}
                avatarName={isMe ? myIdentity.firstName : senderMember?.firstName || '?'}
                avatarDataUrl={
                  isMe ? myIdentity.avatarDataUrl : senderMember?.avatarDataUrl
                }
                transferProgress={progressByMsgId[msg.id]}
                onOpenImage={handleOpenImage}
              />
            );
          })
        )}
        <div ref={messagesEndRef} />
      </main>

      {/* Input Bar */}
      <footer
        className="p-3 border-t border-white/15"
        style={{ backgroundColor: 'var(--bg-color)' }}
      >
        <input
          ref={imageInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => void handleImageSelected(e)}
        />
        <div className="max-w-2xl mx-auto flex items-center gap-2">
          <button
            type="button"
            onClick={() => imageInputRef.current?.click()}
            className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-full bg-black/25 coal-card border-2 border-white/20 hover:border-white/50 flex items-center justify-center shrink-0 transition-colors"
            title="Share Picture (up to 250 MB)"
            aria-label="Share Picture"
          >
            <Plus className="w-5 h-5" />
          </button>

          <input
            className="flex-1 bg-black/25 coal-card border-2 border-white/20 rounded-full py-3 px-5 text-base placeholder:opacity-40 focus:outline-none focus:border-white/50 transition-colors"
            placeholder="Broadcast to family..."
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

