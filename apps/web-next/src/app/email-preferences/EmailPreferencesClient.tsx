"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { stopFollowupEmails } from "@/lib/api";

type Stage = "ask" | "saving" | "done" | "error";

const TOKEN_RE = /^[a-f0-9]{48}$/;

// Asks for one button press instead of opting out on page load: mail
// scanners and link previewers open the links in an email, and a page-load
// opt-out would let them unsubscribe people who never clicked.
export default function EmailPreferencesClient() {
  const token = useSearchParams().get("t") || "";
  const valid = TOKEN_RE.test(token);
  const [stage, setStage] = useState<Stage>("ask");

  const stop = async () => {
    setStage("saving");
    try {
      await stopFollowupEmails(token);
      setStage("done");
    } catch {
      setStage("error");
    }
  };

  if (!valid) {
    return (
      <header className="cj-page-head">
        <div className="cj-page-eyebrow">email · preferences</div>
        <h1 className="cj-page-h1">
          This link is <em className="cj-section-accent">incomplete.</em>
        </h1>
        <p className="cj-page-lede">
          Open the &quot;Stop follow-up emails&quot; link from the bottom of the email
          again, or write to us at{" "}
          <a href="mailto:max@creditodds.com">max@creditodds.com</a> and we will
          take care of it for you.
        </p>
      </header>
    );
  }

  if (stage === "done") {
    return (
      <>
        <header className="cj-page-head">
          <div className="cj-page-eyebrow">email · preferences</div>
          <h1 className="cj-page-h1">
            Done. <em className="cj-section-accent">No more follow-ups.</em>
          </h1>
          <p className="cj-page-lede">
            We won&apos;t send you follow-up emails again. This doesn&apos;t change
            your account or your newsletter subscription.
          </p>
        </header>
        <p style={{ marginTop: "8px" }}>
          <a className="cj-cta-btn" href="https://creditodds.com">
            Back to CreditOdds
          </a>
        </p>
      </>
    );
  }

  return (
    <>
      <header className="cj-page-head">
        <div className="cj-page-eyebrow">email · preferences</div>
        <h1 className="cj-page-h1">
          Stop <em className="cj-section-accent">follow-up emails?</em>
        </h1>
        <p className="cj-page-lede">
          Confirm below and we won&apos;t send you follow-up emails again. This
          doesn&apos;t change your account or your newsletter subscription.
        </p>
      </header>
      <p style={{ marginTop: "8px" }}>
        <button
          type="button"
          className="cj-cta-btn"
          onClick={stop}
          disabled={stage === "saving"}
        >
          {stage === "saving" ? "Saving..." : "Stop follow-up emails"}
        </button>
      </p>
      {stage === "error" && (
        <p role="alert" style={{ marginTop: "12px" }}>
          That didn&apos;t save. Please try again, or write to{" "}
          <a href="mailto:max@creditodds.com">max@creditodds.com</a>.
        </p>
      )}
    </>
  );
}
