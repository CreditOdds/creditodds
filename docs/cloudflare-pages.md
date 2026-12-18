# CreditOdds Pages rollout

Only the Next.js static export moves. The API, Firebase sign-in, storage, CDN, content generation and social publishing keep their existing destinations.

## Publishing

The Pages project is `creditodds`, with `main` as the production branch. GitHub Actions runs the existing web build on Node from .nvmrc. Set the repository variable CLOUDFLARE_ACCOUNT_ID and the secrets CLOUDFLARE_API_TOKEN (Pages edit) and PAGES_PUBLIC_ENV_JSON (only the NEXT_PUBLIC_ values from the web app). Update the latter whenever public web configuration changes.

The code workflow dispatches pages.yml for main. Each content workflow dispatches it after the existing data update, before waiting for the resulting public URL. The publishing job checks out the current main branch when its turn starts so pending content changes are combined. A manual run of Publish CreditOdds Pages on main republishes after a failed build. Check that run separately from the initiating workflow.

The default is dual publishing. Keep CREDITODDS_PAGES_ONLY unset during validation. The preview may be public and has noindex. Never put credentials in the export. Generated files derive from the same headers and redirects used on Amplify. Two fixed API paths use a Pages Function. All other requests go to static files.

## Domain and verification

1. Compare all DNS records against a fresh Route 53 export. Preserve the existing web destinations during nameserver migration. Convert alias records to DNS-only CNAMEs and flatten the root only. Preserve MX, TXT, signing keys, Firebase, API Gateway, CloudFront and certificate validation. Verify the staged zone against its assigned servers before updating the registrar. Keep the old zone.
2. Verify the GitHub build against Amplify on desktop and mobile, including assets, sitemap paths, deep links, redirects, JSON, social images, missing pages, comparisons and calculators. Confirm real sign-in and wallet access using an authorized hostname before directing public traffic. A pages.dev URL is outside the production Firebase allowlist.
3. After approval and successful DNS verification, attach both web hostnames in Pages and verify certificates and the public URLs. Confirm the real domains remain indexable. Check email, redirects, sign-in, wallet reload, recommendations and the next GitHub publication. Keep Amplify current until stable.
4. Set CREDITODDS_PAGES_ONLY to true only after those checks. Verify a main publication reaches Pages without a new Amplify job.

## Rollback

Unset CREDITODDS_PAGES_ONLY. Confirm the latest Amplify release is current or run Deploy Frontend on main and wait for Amplify to succeed. Restore only the apex and www to their saved Amplify distribution as DNS-only records. Verify TLS, sign-in and public pages. Keep all unrelated records intact. If the zone delegation itself fails, restore the saved Route 53 nameservers at the registrar and allow for resolver caching.
