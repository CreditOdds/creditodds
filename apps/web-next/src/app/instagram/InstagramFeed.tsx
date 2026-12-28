'use client';

import Image from 'next/image';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { ArrowRightIcon, MagnifyingGlassIcon } from '@heroicons/react/24/outline';
import { getInstagramPosts, type InstagramPost } from '@/lib/api';
import styles from './instagram.module.css';

const pageSize = 12;
const date = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

function Story({ post, title, featured, eager }: { post: InstagramPost; title: string; featured: boolean; eager: boolean }) {
  const [missing, setMissing] = useState(false);
  const article = post.path.startsWith('/articles/');
  return (
    <Link className={styles.story} prefetch={false}
      href={`${post.path}?utm_source=instagram&utm_medium=social&utm_campaign=link-in-bio`}>
      {!missing && (
        <Image unoptimized width={1080} height={1350} loading={eager ? 'eager' : 'lazy'}
          src={`https://d2rswc0dd0ndyt.cloudfront.net/social-images/${post.image}`}
          alt={`Instagram post about ${title}`} onError={() => setMissing(true)} />
      )}
      <div className={styles.copy}>
        <div className={styles.meta}>
          <span>{article ? 'Article' : 'News'}</span>
          <time dateTime={post.postedAt}>{date.format(new Date(post.postedAt))}</time>
        </div>
        <h2>{title}</h2>
        {featured && <span className={styles.read}>{article ? 'Read article' : 'Read story'} <ArrowRightIcon /></span>}
      </div>
    </Link>
  );
}

export default function InstagramFeed({ titles }: { titles: Record<string, string> }) {
  const [posts, setPosts] = useState<InstagramPost[] | 'error' | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(pageSize);

  useEffect(() => {
    const controller = new AbortController();
    getInstagramPosts(controller.signal).then(rows => {
      if (!controller.signal.aborted) {
        setPosts(rows.filter(post => Object.hasOwn(titles, post.path)
          && /^[a-z0-9_-]+\.jpe?g$/i.test(post.image) && Number.isFinite(Date.parse(post.postedAt))));
      }
    }).catch(() => {
      if (!controller.signal.aborted) setPosts('error');
    });
    return () => controller.abort();
  }, [titles, attempt]);

  if (posts === null) return <div role="status" className={styles.status}>Loading posts…</div>;
  if (posts === 'error') return (
    <div role="status" className={styles.status}>
      We couldn’t load the posts.
      <button onClick={() => { setPosts(null); setAttempt(attempt + 1); }}>Try again</button>
    </div>
  );
  if (!posts.length) return <p className={styles.status}>New Instagram posts will appear here.</p>;

  const matches = posts.filter(post => titles[post.path].toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <>
      {posts.length > 6 && (
        <label className={styles.search}>
          <MagnifyingGlassIcon />
          <input type="search" aria-label="Search posts" placeholder="Search posts" value={query}
            onChange={event => { setQuery(event.target.value); setLimit(pageSize); }} />
        </label>
      )}
      {!matches.length && <p role="status" className={styles.status}>No posts match your search.</p>}
      <div className={styles.grid}>
        {matches.slice(0, limit).map((post, index) => (
          <Story key={`${post.path}-${post.postedAt}-${post.image}`} post={post}
            title={titles[post.path]} featured={matches.length === 1} eager={index < 2} />
        ))}
      </div>
      {matches.length > limit && <button className={styles.more} onClick={() => setLimit(limit + pageSize)}>Show more posts</button>}
    </>
  );
}
