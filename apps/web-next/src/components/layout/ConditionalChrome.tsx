'use client';

import { usePathname } from 'next/navigation';
import Navbar from './Navbar';

export function ConditionalNavbar() {
  // The Instagram landing page has its own compact navigation for in-app browsers.
  const pathname = usePathname();
  if (pathname === '/instagram' || pathname === '/instagram/') return null;
  return <Navbar />;
}
