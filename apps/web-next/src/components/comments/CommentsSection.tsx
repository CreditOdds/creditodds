'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuth } from '@/auth/AuthProvider';
import UserAvatar from '@/components/user/UserAvatar';
import { usePublicHandle } from '@/hooks/usePublicHandle';
import { useIsAdmin } from '@/lib/admin';
import {
  CommentApiError,
  deleteComment,
  getComments,
  postComment,
  type CommentContentType,
  type PublicComment,
} from '@/lib/api';

const BODY_MAX = 2000;
// Replies keep nesting in the data, but the indent stops here so deep threads
// stay readable on a phone.
const MAX_INDENT_DEPTH = 4;

// Where each content type lives, for the sign-in redirect back to the thread.
const CONTENT_PATHS: Record<CommentContentType, string> = {
  article: '/articles',
  news: '/news',
  card: '/card',
};

type Props = {
  contentType: CommentContentType;
  contentKey: string;
  // Embedded inside a page section that already supplies the heading and the
  // #comments anchor (the card page's numbered sections). Drops this
  // component's own heading, id and top rule.
  embedded?: boolean;
};

type Node = { comment: PublicComment; children: Node[] };

function relativeTime(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '';
  const secs = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (secs < 60) return 'just now';
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

// Build the reply tree. Top-level comments newest first, replies oldest first
// (a conversation reads top to bottom). A comment its author deleted is only
// kept as a tombstone when something under it is still shown; a comment an
// admin removed always shows its "Removed by admin" marker.
function buildTree(comments: PublicComment[]): Node[] {
  const byParent = new Map<number | null, PublicComment[]>();
  const ids = new Set(comments.map((c) => c.id));
  for (const c of comments) {
    const parent = c.parent_id !== null && ids.has(c.parent_id) ? c.parent_id : null;
    const list = byParent.get(parent) ?? [];
    list.push(c);
    byParent.set(parent, list);
  }
  const build = (parent: number | null): Node[] => {
    const list = [...(byParent.get(parent) ?? [])];
    list.sort((a, b) => {
      const diff = new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
      return (parent === null ? -diff : diff) || (parent === null ? b.id - a.id : a.id - b.id);
    });
    return list
      .map((comment) => ({ comment, children: build(comment.id) }))
      .filter((n) => n.comment.status !== 'deleted' || n.children.length > 0);
  };
  return build(null);
}

export default function CommentsSection({ contentType, contentKey, embedded = false }: Props) {
  const { authState, getToken } = useAuth();
  const user = authState.user;
  const myHandle = usePublicHandle(user?.uid);
  const isAdmin = useIsAdmin(user);

  const [comments, setComments] = useState<PublicComment[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [replyTo, setReplyTo] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [reloadKey, setReloadKey] = useState(0);

  // Wait for auth to settle so signed-in viewers skip the CDN cache and see
  // their own recent comments. A retry (reloadKey > 0) also skips the cache.
  useEffect(() => {
    if (authState.isLoading) return;
    let cancelled = false;
    getComments(contentType, contentKey, Boolean(user) || reloadKey > 0)
      .then((list) => {
        if (cancelled) return;
        // Keep this viewer's own held comments, which the public read omits.
        setComments((prev) => [
          ...list,
          ...prev.filter((c) => c.status === 'pending' && !list.some((l) => l.id === c.id)),
        ]);
        setLoadError(false);
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setLoadError(true);
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [authState.isLoading, user, contentType, contentKey, reloadKey]);

  const retry = () => {
    setLoading(true);
    setReloadKey((k) => k + 1);
  };

  const tree = useMemo(() => buildTree(comments), [comments]);
  const visibleCount = comments.filter((c) => c.status === 'visible').length;

  const submit = useCallback(
    async (body: string, parentId: number | null): Promise<string | null> => {
      const token = await getToken();
      if (!token) return 'Please sign in again.';
      try {
        const { comment, held_for_review } = await postComment(
          { content_type: contentType, content_key: contentKey, body, parent_id: parentId },
          token
        );
        setComments((prev) => [...prev, comment]);
        setReplyTo(null);
        setNotice(
          held_for_review
            ? 'Comments with links are reviewed before they appear. Yours will show up once it is approved.'
            : null
        );
        return null;
      } catch (err) {
        return err instanceof CommentApiError ? err.message : 'Could not post your comment. Try again.';
      }
    },
    [contentType, contentKey, getToken]
  );

  const remove = useCallback(
    async (id: number): Promise<string | null> => {
      const token = await getToken();
      if (!token) return 'Please sign in again.';
      try {
        const { status } = await deleteComment(id, token);
        setComments((prev) =>
          prev.map((c) => (c.id === id ? { ...c, status, body: null, author: null } : c))
        );
        return null;
      } catch (err) {
        return err instanceof CommentApiError ? err.message : 'Could not delete the comment.';
      }
    },
    [getToken]
  );

  const loginHref = `/login?redirect=${encodeURIComponent(`${CONTENT_PATHS[contentType]}/${contentKey}#comments`)}`;
  const canPost = Boolean(user && user.emailVerified);

  return (
    <section
      className={'comments-v2' + (embedded ? ' cm-embedded' : '')}
      id={embedded ? undefined : 'comments'}
      aria-labelledby={embedded ? undefined : 'comments-heading'}
      aria-label={embedded ? 'Comments' : undefined}
    >
      {!embedded && (
        <h2 id="comments-heading" className="cm-heading">
          Comments{visibleCount > 0 && <span className="cm-count">{visibleCount}</span>}
        </h2>
      )}

      {authState.isLoading ? null : !user ? (
        <div className="cm-signin">
          <span>Join the conversation.</span>
          <Link href={loginHref} className="btn btn-primary">
            Sign in to comment
          </Link>
        </div>
      ) : !canPost ? (
        <div className="cm-signin">
          <span>Verify your email address to comment.</span>
        </div>
      ) : (
        <Composer
          seed={myHandle ?? undefined}
          placeholder="Share your experience or ask a question"
          submitLabel="Post comment"
          onSubmit={(body) => submit(body, null)}
        />
      )}

      {notice && (
        <p className="cm-notice" role="status">
          {notice}
        </p>
      )}

      {loading ? (
        <p className="cm-empty">Loading comments…</p>
      ) : loadError ? (
        <p className="cm-empty">
          Comments couldn&apos;t load.{' '}
          <button type="button" className="cm-link" onClick={retry}>
            Retry
          </button>
        </p>
      ) : tree.length === 0 ? (
        <p className="cm-empty">No comments yet. Be the first.</p>
      ) : (
        <ol className="cm-list">
          {tree.map((node) => (
            <CommentItem
              key={node.comment.id}
              node={node}
              depth={0}
              myHandle={myHandle}
              isAdmin={isAdmin}
              canPost={canPost}
              replyTo={replyTo}
              setReplyTo={setReplyTo}
              onReply={submit}
              onDelete={remove}
            />
          ))}
        </ol>
      )}
    </section>
  );
}

type ItemProps = {
  node: Node;
  depth: number;
  myHandle: string | null;
  isAdmin: boolean;
  canPost: boolean;
  replyTo: number | null;
  setReplyTo: (id: number | null) => void;
  onReply: (body: string, parentId: number) => Promise<string | null>;
  onDelete: (id: number) => Promise<string | null>;
};

function CommentItem({ node, depth, myHandle, isAdmin, canPost, replyTo, setReplyTo, onReply, onDelete }: ItemProps) {
  const { comment, children } = node;
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isTombstone = comment.status === 'removed' || comment.status === 'deleted';
  const isMine = Boolean(myHandle && comment.author?.handle === myHandle);
  const isPending = comment.status === 'pending';
  const canDelete = !isTombstone && (isMine || isAdmin);
  const deleteLabel = isMine ? 'Delete' : 'Remove';

  const handleDelete = async () => {
    setBusy(true);
    const err = await onDelete(comment.id);
    setBusy(false);
    setConfirming(false);
    setError(err);
  };

  return (
    <li className={'cm-item' + (depth >= MAX_INDENT_DEPTH ? ' cm-item-flat' : '')}>
      <div className={'cm-comment' + (isTombstone ? ' cm-tombstone' : '')}>
        {isTombstone ? (
          <p className="cm-tombstone-text">
            {comment.status === 'removed' ? 'Removed by admin' : 'Deleted by user'}
          </p>
        ) : (
          <>
            <div className="cm-meta">
              <span className={'cm-avatar' + (comment.author ? '' : ' cm-avatar-deleted')} aria-hidden="true">
                <UserAvatar seed={comment.author?.avatar_seed ?? 'deleted-user'} size={28} />
              </span>
              <span className={'cm-name' + (comment.author ? '' : ' cm-name-deleted')}>
                {comment.author?.handle ?? 'Deleted user'}
              </span>
              {comment.author?.is_admin && <span className="cm-badge">Admin</span>}
              {isMine && <span className="cm-you">you</span>}
              <time className="cm-time" dateTime={comment.created_at} title={new Date(comment.created_at).toUTCString()}>
                {relativeTime(comment.created_at)}
              </time>
              {isPending && <span className="cm-pending">Awaiting review</span>}
            </div>
            <p className="cm-body">{comment.body}</p>
            <div className="cm-actions">
              {canPost && !isPending && (
                <button
                  type="button"
                  className="cm-link"
                  onClick={() => setReplyTo(replyTo === comment.id ? null : comment.id)}
                >
                  Reply
                </button>
              )}
              {canDelete && !confirming && (
                <button type="button" className="cm-link cm-link-danger" onClick={() => setConfirming(true)}>
                  {deleteLabel}
                </button>
              )}
              {confirming && (
                <span className="cm-confirm">
                  {isMine ? 'Delete your comment?' : 'Remove this comment?'}
                  <button type="button" className="cm-link cm-link-danger" disabled={busy} onClick={handleDelete}>
                    {busy ? 'Working…' : `Yes, ${deleteLabel.toLowerCase()}`}
                  </button>
                  <button type="button" className="cm-link" disabled={busy} onClick={() => setConfirming(false)}>
                    Cancel
                  </button>
                </span>
              )}
            </div>
            {error && <p className="cm-error">{error}</p>}
          </>
        )}
      </div>

      {replyTo === comment.id && (
        <div className="cm-reply-box">
          <Composer
            seed={myHandle ?? undefined}
            placeholder={`Reply to ${comment.author?.handle ?? 'this comment'}`}
            submitLabel="Reply"
            autoFocus
            onCancel={() => setReplyTo(null)}
            onSubmit={(body) => onReply(body, comment.id)}
          />
        </div>
      )}

      {children.length > 0 && (
        <ol className="cm-list cm-replies">
          {children.map((child) => (
            <CommentItem
              key={child.comment.id}
              node={child}
              depth={depth + 1}
              myHandle={myHandle}
              isAdmin={isAdmin}
              canPost={canPost}
              replyTo={replyTo}
              setReplyTo={setReplyTo}
              onReply={onReply}
              onDelete={onDelete}
            />
          ))}
        </ol>
      )}
    </li>
  );
}

type ComposerProps = {
  seed?: string;
  placeholder: string;
  submitLabel: string;
  autoFocus?: boolean;
  onSubmit: (body: string) => Promise<string | null>;
  onCancel?: () => void;
};

function Composer({ seed, placeholder, submitLabel, autoFocus, onSubmit, onCancel }: ComposerProps) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmed = text.trim();
  const tooLong = text.length > BODY_MAX;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!trimmed || tooLong || busy) return;
    setBusy(true);
    setError(null);
    const err = await onSubmit(trimmed);
    setBusy(false);
    if (err) setError(err);
    else setText('');
  };

  return (
    <form className="cm-composer" onSubmit={handleSubmit}>
      <span className="cm-avatar" aria-hidden="true">
        <UserAvatar seed={seed} size={28} />
      </span>
      <div className="cm-composer-main">
        <textarea
          className="cm-input"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={placeholder}
          aria-label={placeholder}
          rows={3}
          autoFocus={autoFocus}
          disabled={busy}
        />
        <div className="cm-composer-row">
          <span className={'cm-counter' + (tooLong ? ' cm-counter-over' : '')}>
            {text.length > BODY_MAX - 200 ? `${text.length}/${BODY_MAX}` : ''}
          </span>
          {onCancel && (
            <button type="button" className="btn btn-ghost" onClick={onCancel} disabled={busy}>
              Cancel
            </button>
          )}
          <button type="submit" className="btn btn-primary" disabled={!trimmed || tooLong || busy}>
            {busy ? 'Posting…' : submitLabel}
          </button>
        </div>
        {error && <p className="cm-error">{error}</p>}
      </div>
    </form>
  );
}
