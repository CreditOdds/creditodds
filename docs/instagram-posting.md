# Instagram article and news posts

The CreditOdds queue script can create a 1080 × 1350 JPEG and a separate caption for Instagram. It uses the OpenAI editorial illustration from `article_images/` or the original `news_images/` hero. It renders the headline and three takeaways with Sharp. It does not call the image model again.

The extra text request uses the title, summary and first 24,000 characters of the article content or news body. The caption includes the same three bullets between two explanatory paragraphs and ends with “Link in bio.” The service leaves Instagram comments and the profile link alone. The script checks copy length, reported dollar amounts and percentages, and the existing summary attribution rules. These checks do not verify every claim. Inspect dry runs before rolling out prompt changes.

## Preview

With `OPENAI_API_KEY` set and the hero already on the CDN, run

```sh
INSTAGRAM_ENABLED=true node scripts/queue-social.js --type article --dry-run \
  --files data/articles/chase-5-24-rule-explained.yaml
```

The log prints a temporary directory containing `post.jpg` and `caption.txt`. A dry run uses OpenAI but never sends a queue request. Use `--type news` with a news YAML for the news layout.

## Enable

1. Follow [the social posting service setup](https://github.com/CreditOdds/social-posting-service#enabling-instagram-for-creditodds) first. Apply migration 009, deploy the service and enable the connected professional account. Keep Meta credentials in that service.
2. Set the CreditOdds GitHub Actions **variable** `INSTAGRAM_ENABLED` to `true`. This enables the article and news workflows and the article portion of the manual evergreen batch. Other post types are unchanged.
3. Review **Instagram preview** in the social dashboard. Publication follows the existing schedule, which can run within a minute. Previewing is optional and does not hold the queue.

If the hero or copy fails, the job warns and queues the regular post without Instagram. A dry run exits with an error in that case. Do not rerun the whole workflow to recover an Instagram-only failure. That can repost to other networks. For a missing version, compose a post with just Instagram selected. For a failed publish, use the service's retry action, which skips successful platforms.

Unset the variable to stop generating new Instagram versions. Disable the account in the service to stop publishing queued versions.

## Instagram bio link

Use [creditodds.com/instagram](https://creditodds.com/instagram) as the profile link for @creditodds. The static page matches live results from `GET /instagram-posts` against the titles and paths in the deployed articles and news collections. A successful Instagram publication appears on the next page load after cache expiry (30 seconds), using its original social JPEG. Older articles shared again appear by Instagram posting date.

The feed includes up to 500 recent successful article and news results from the social posting service. Manual posts outside the service and deletions on Instagram are not synced. Keep the posted JPEGs in the social image bucket. No Meta credentials are required by the website.
