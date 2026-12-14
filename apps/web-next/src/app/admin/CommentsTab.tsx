'use client';

import { useEffect, useState } from 'react';
import {
  getAdminComments,
  moderateComment,
  type AdminComment,
  type CommentStatus,
} from '@/lib/api';

type Filter = 'all' | CommentStatus;

// "All" first: the tab is for reviewing everything people post, newest
// first. Pending only fills up when a comment contains a link.
const FILTERS: { id: Filter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'pending', label: 'Pending' },
  { id: 'visible', label: 'Visible' },
  { id: 'removed', label: 'Removed' },
  { id: 'deleted', label: 'Deleted by user' },
];

const PAGE_SIZE = 50;
const COLUMNS = 'minmax(260px, 2.4fr) minmax(140px, 1fr) minmax(130px, 0.9fr) 96px 150px 150px';

const STATUS_STYLE: Record<CommentStatus, { bg: string; fg: string }> = {
  visible: { bg: 'var(--accent-2)', fg: 'var(--accent-deep)' },
  pending: { bg: '#fef3c7', fg: '#92400e' },
  removed: { bg: 'var(--warn-2)', fg: 'var(--warn)' },
  deleted: { bg: 'var(--paper-2)', fg: 'var(--muted)' },
};

function contentHref(c: AdminComment): string {
  const base = c.content_type === 'article' ? '/articles' : `/${c.content_type}`;
  return `${base}/${c.content_key}#comments`;
}

export default function CommentsTab({
  getToken,
  onUserClick,
  onPendingCountChange,
}: {
  getToken: () => Promise<string | null>;
  onUserClick: (userId: string) => void;
  onPendingCountChange?: (count: number) => void;
}) {
  const [filter, setFilter] = useState<Filter>('all');
  const [pendingCount, setPendingCount] = useState(0);
  const [offset, setOffset] = useState(0);
  const [rows, setRows] = useState<AdminComment[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  const [reloadKey, setReloadKey] = useState(0);

  // `loading` is raised by whatever changes filter/offset (initial state is
  // true); the effect only lowers it, so it never sets state synchronously.
  useEffect(() => {
    let cancelled = false;
    getToken()
      .then((token) => {
        if (!token) throw new Error('Not signed in');
        return getAdminComments(token, filter, PAGE_SIZE, offset);
      })
      .then((data) => {
        if (cancelled) return;
        setRows(data.comments);
        setTotal(data.total);
        setError(null);
        setPendingCount(data.pending_count);
        onPendingCountChange?.(data.pending_count);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load comments');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [getToken, filter, offset, reloadKey, onPendingCountChange]);

  const changeView = (nextFilter: Filter, nextOffset: number) => {
    if (nextFilter === filter && nextOffset === offset) return;
    setLoading(true);
    setFilter(nextFilter);
    setOffset(nextOffset);
  };

  const act = async (comment: AdminComment, action: 'approve' | 'remove' | 'restore') => {
    setBusyId(comment.id);
    setError(null);
    try {
      const token = await getToken();
      if (!token) throw new Error('Not signed in');
      const { status } = await moderateComment(comment.id, action, token);
      setRows((prev) => prev.map((r) => (r.id === comment.id ? { ...r, status } : r)));
      // Refresh counts (and drop the row from a status-filtered view).
      setReloadKey((k) => k + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
        {FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            className={'av-tab' + (filter === f.id ? ' active' : '')}
            onClick={() => changeView(f.id, 0)}
          >
            {f.label}
            {f.id === 'pending' && pendingCount > 0 && ` · ${pendingCount}`}
          </button>
        ))}
      </div>

      {error && (
        <p style={{ color: 'var(--warn)', fontSize: 13, margin: '0 0 12px' }}>{error}</p>
      )}

      <div className="av-tape">
        <div className="av-tape-scroll">
          <div className="av-tape-head" style={{ gridTemplateColumns: COLUMNS }}>
            <span>Comment</span>
            <span>On</span>
            <span>Author</span>
            <span>Status</span>
            <span>Posted</span>
            <span>Actions</span>
          </div>
          {loading ? (
            <div className="av-tape-empty">Loading…</div>
          ) : rows.length === 0 ? (
            <div className="av-tape-empty">
              {filter === 'pending' ? 'Nothing waiting for review.' : 'No comments.'}
            </div>
          ) : (
            rows.map((c) => {
              const style = STATUS_STYLE[c.status];
              const busy = busyId === c.id;
              return (
                <div key={c.id} className="av-tape-row" style={{ gridTemplateColumns: COLUMNS, alignItems: 'start' }}>
                  <span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 13.5, lineHeight: 1.45 }}>
                    {c.parent_id && (
                      <span style={{ color: 'var(--muted)', fontSize: 12 }}>↳ reply to #{c.parent_id} · </span>
                    )}
                    {c.body}
                  </span>
                  <a
                    href={contentHref(c)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="av-link"
                    style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                    title={c.content_key}
                  >
                    {c.content_key}
                  </a>
                  <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                    {c.user_id ? (
                      <button
                        type="button"
                        className="av-link av-mono"
                        style={{ textAlign: 'left' }}
                        onClick={() => onUserClick(c.user_id as string)}
                        title={c.user_id}
                      >
                        {c.handle}
                      </button>
                    ) : (
                      <span style={{ color: 'var(--muted)', fontStyle: 'italic' }}>Deleted user</span>
                    )}
                    {c.is_admin && <span style={{ fontSize: 11, color: 'var(--muted)' }}>admin</span>}
                  </span>
                  <span>
                    <span
                      style={{
                        display: 'inline-block',
                        padding: '1px 8px',
                        borderRadius: 999,
                        fontSize: 11.5,
                        fontWeight: 600,
                        background: style.bg,
                        color: style.fg,
                      }}
                    >
                      {c.status}
                    </span>
                  </span>
                  <span className="av-mono" style={{ fontSize: 12 }}>
                    {new Date(c.created_at).toLocaleString()}
                  </span>
                  <span style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                    {c.status === 'pending' && (
                      <button type="button" className="av-link" disabled={busy} onClick={() => act(c, 'approve')}>
                        Approve
                      </button>
                    )}
                    {(c.status === 'pending' || c.status === 'visible') && (
                      <button
                        type="button"
                        className="av-link"
                        style={{ color: 'var(--warn)' }}
                        disabled={busy}
                        onClick={() => act(c, 'remove')}
                      >
                        Remove
                      </button>
                    )}
                    {c.status === 'removed' && (
                      <button type="button" className="av-link" disabled={busy} onClick={() => act(c, 'restore')}>
                        Restore
                      </button>
                    )}
                  </span>
                </div>
              );
            })
          )}
        </div>
      </div>

      {total > PAGE_SIZE && (
        <div style={{ display: 'flex', gap: 12, alignItems: 'center', marginTop: 12, fontSize: 13 }}>
          <button
            type="button"
            className="av-link"
            disabled={offset === 0 || loading}
            onClick={() => changeView(filter, Math.max(0, offset - PAGE_SIZE))}
          >
            ← Newer
          </button>
          <span style={{ color: 'var(--muted)' }}>
            {offset + 1}–{Math.min(offset + PAGE_SIZE, total)} of {total}
          </span>
          <button
            type="button"
            className="av-link"
            disabled={offset + PAGE_SIZE >= total || loading}
            onClick={() => changeView(filter, offset + PAGE_SIZE)}
          >
            Older →
          </button>
        </div>
      )}
    </div>
  );
}
