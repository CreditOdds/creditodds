import { Metadata } from "next";
import { Suspense } from "react";
import { V2Footer } from "@/components/landing-v2/Chrome";
import EmailPreferencesClient from "./EmailPreferencesClient";
import "../landing.css";
import "../static-pages.css";

export const metadata: Metadata = {
  title: "Email Preferences",
  description: "Stop follow-up emails from CreditOdds.",
  robots: { index: false, follow: false },
  alternates: {
    canonical: "https://creditodds.com/email-preferences",
  },
};

// Target of the "Stop follow-up emails" link in our one-time follow-up
// emails (?t=<token>). Statically exported; the token is read client-side.
export default function EmailPreferencesPage() {
  return (
    <div className="landing-v2 static-v2">
      <div className="cj-terminal">
        <nav className="cj-crumbs" aria-label="Breadcrumb">
          <span className="cj-crumb cj-crumb-current">Email preferences</span>
        </nav>
        <span className="cj-spacer" />
      </div>

      <div className="cj-layout">
        <main className="cj-main-static">
          <Suspense fallback={null}>
            <EmailPreferencesClient />
          </Suspense>
        </main>
      </div>

      <V2Footer />
    </div>
  );
}
