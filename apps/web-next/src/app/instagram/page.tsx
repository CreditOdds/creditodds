import type { Metadata } from 'next';
import Image from 'next/image';
import Link from 'next/link';
import {
  ArrowRightIcon, ChartBarIcon, CreditCardIcon, BookOpenIcon, NewspaperIcon,
} from '@heroicons/react/24/outline';
import { getArticles } from '@/lib/articles';
import { getNews } from '@/lib/news';
import InstagramFeed from './InstagramFeed';
import styles from './instagram.module.css';

const url = 'https://creditodds.com/instagram';
const description = 'Find the full articles and credit card news shared on @creditodds. Check your approval odds and compare credit cards.';

export const metadata: Metadata = {
  title: 'Instagram links',
  description,
  alternates: { canonical: url },
  openGraph: { title: 'CreditOdds on Instagram', description, url, type: 'website' },
};

export default async function InstagramPage() {
  // Only link to stories present in this export. The feed supplies publication
  // order and artwork independently, including later evergreen reposts.
  const [articles, news] = await Promise.all([getArticles(), getNews()]);
  const titles: Record<string, string> = {};
  for (const article of articles) titles[`/articles/${article.slug}`] = article.social_title || article.title;
  for (const item of news) titles[`/news/${item.id}`] = item.title;

  return (
    <div className={styles.page}>
      <div className={styles.wrap}>
        <header className={styles.header}>
          <Link href="/" prefetch={false}>
            <Image unoptimized priority src="/assets/CreditOdds_LogoText_with Icon-01.svg" width={185} height={48} alt="CreditOdds" />
          </Link>
          <a href="https://www.instagram.com/creditodds/" className={styles.profile}>
            <svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2">
              <rect x="3" y="3" width="18" height="18" rx="5" />
              <circle cx="12" cy="12" r="4.25" />
              <circle cx="17.5" cy="6.5" r="1.2" fill="currentColor" stroke="none" />
            </svg>
            @creditodds
          </a>
        </header>
        <nav aria-label="Credit card tools" className={styles.tools}>
          <Link href="/check-odds" prefetch={false}>
            <ChartBarIcon /> Check my approval odds <ArrowRightIcon />
          </Link>
          <Link href="/compare" prefetch={false}>
            <CreditCardIcon /> Compare credit cards <ArrowRightIcon />
          </Link>
        </nav>
        <section aria-labelledby="feed">
          <h1 id="feed">From Instagram</h1>
          <InstagramFeed titles={titles} />
        </section>
        <nav className={styles.browse} aria-label="More from CreditOdds">
          <Link href="/articles" prefetch={false}><BookOpenIcon /> All articles</Link>
          <Link href="/news" prefetch={false}><NewspaperIcon /> All news</Link>
        </nav>
      </div>
    </div>
  );
}
