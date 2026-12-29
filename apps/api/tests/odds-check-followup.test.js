jest.mock("../src/db", () => ({ query: jest.fn(), end: jest.fn() }));
jest.mock("../src/lib/cards-cdn", () => ({ fetchCardsFromCDN: jest.fn() }));
jest.mock("../src/lib/brevo", () => ({
  canSendTransactional: jest.fn(() => true),
  getContact: jest.fn(),
  sendTransactionalEmail: jest.fn(),
}));
const mockGetUser = jest.fn();
jest.mock("../src/lib/firebase-init", () => ({ initFirebase: () => ({ getUser: mockGetUser }) }));

const mysql = require("../src/db");
const brevo = require("../src/lib/brevo");
const { fetchCardsFromCDN } = require("../src/lib/cards-cdn");
const { OddsCheckFollowupHandler } = require("../src/handlers/odds-check-followup");
const { FollowupOptoutHandler } = require("../src/handlers/followup-optout");
const { buildEmail } = require("../src/lib/odds-check-followup-email");

let candidates;
let clicked;
let claimResult;

const calls = (re) => mysql.query.mock.calls.filter(([sql]) => re.test(sql));
const inserts = () => calls(/INSERT IGNORE INTO followup_emails/);

beforeEach(() => {
  jest.clearAllMocks();
  process.env.ODDS_FOLLOWUP_ENABLED = "true";
  process.env.FIREBASE_SERVICE_ACCOUNT_B64 = "x";
  delete process.env.ODDS_FOLLOWUP_MAX_PER_RUN;
  candidates = [{ user_id: "uid-1", last_search: "2026-12-01" }];
  clicked = [{ card_name: "Card A", card_image_link: "a.png" }];
  claimResult = { affectedRows: 1 };
  mysql.end.mockResolvedValue();
  mysql.query.mockImplementation(async (sql) => {
    if (/FROM approval_searches/.test(sql)) return candidates;
    if (/FROM card_apply_clicks/.test(sql)) return clicked;
    if (/INSERT IGNORE INTO followup_emails/.test(sql)) return claimResult;
    return {};
  });
  fetchCardsFromCDN.mockResolvedValue([{ card_name: "Card A", slug: "card-a" }]);
  mockGetUser.mockResolvedValue({ email: "max@example.com", emailVerified: true, disabled: false });
  brevo.canSendTransactional.mockReturnValue(true);
  brevo.getContact.mockResolvedValue({ emailBlacklisted: false });
  brevo.sendTransactionalEmail.mockResolvedValue({});
});

describe("OddsCheckFollowup sender", () => {
  test("does nothing at all when the switch is off", async () => {
    process.env.ODDS_FOLLOWUP_ENABLED = "false";
    const out = await OddsCheckFollowupHandler({ source: "aws.events" });
    expect(out).toEqual({ enabled: false, sent: 0 });
    expect(mysql.query).not.toHaveBeenCalled();
    expect(brevo.sendTransactionalEmail).not.toHaveBeenCalled();
  });

  test("claims the user before sending, then marks sent, naming clicked cards", async () => {
    const out = await OddsCheckFollowupHandler({});
    expect(out.sent).toBe(1);

    const order = mysql.query.mock.invocationCallOrder;
    const claimIdx = mysql.query.mock.calls.findIndex(([sql]) => /INSERT IGNORE INTO followup_emails/.test(sql));
    expect(order[claimIdx]).toBeLessThan(brevo.sendTransactionalEmail.mock.invocationCallOrder[0]);

    const mail = brevo.sendTransactionalEmail.mock.calls[0][0];
    expect(mail.to).toBe("max@example.com");
    expect(mail.subject).toBe("Did you apply for the Card A?");
    expect(mail.htmlContent).toContain(encodeURIComponent("/card/card-a?submit=true"));
    const token = inserts()[0][1][2];
    expect(token).toMatch(/^[a-f0-9]{48}$/);
    expect(mail.htmlContent).toContain(`email-preferences?t=${token}`);
    expect(calls(/status = 'sent'/)).toHaveLength(1);
  });

  test("never sends when the claim row already exists", async () => {
    claimResult = { affectedRows: 0 };
    const out = await OddsCheckFollowupHandler({});
    expect(out.sent).toBe(0);
    expect(brevo.sendTransactionalEmail).not.toHaveBeenCalled();
  });

  test("newsletter-unsubscribed users are permanently skipped, not emailed", async () => {
    brevo.getContact.mockResolvedValue({ emailBlacklisted: true });
    const out = await OddsCheckFollowupHandler({});
    expect(out.sent).toBe(0);
    expect(out.skipped).toEqual({ "unsubscribed from newsletter": 1 });
    expect(brevo.sendTransactionalEmail).not.toHaveBeenCalled();
    expect(inserts()[0][0]).toMatch(/'skipped'/);
  });

  test.each([
    ["Brevo lookup error", () => brevo.getContact.mockRejectedValue(new Error("503"))],
    ["Firebase lookup error", () => mockGetUser.mockRejectedValue(new Error("network"))],
    ["unverified email", () => mockGetUser.mockResolvedValue({ email: "a@b.c", emailVerified: false })],
  ])("%s defers: no send and no row written", async (_name, arrange) => {
    arrange();
    const out = await OddsCheckFollowupHandler({});
    expect(out.sent).toBe(0);
    expect(brevo.sendTransactionalEmail).not.toHaveBeenCalled();
    expect(inserts()).toHaveLength(0);
  });

  test("a failed send is recorded as failed and not retried", async () => {
    brevo.sendTransactionalEmail.mockRejectedValue(new Error("Brevo 500"));
    const out = await OddsCheckFollowupHandler({});
    expect(out.sent).toBe(0);
    expect(calls(/status = 'failed'/)).toHaveLength(1);
    expect(brevo.sendTransactionalEmail).toHaveBeenCalledTimes(1);
  });

  test("caps sends per run", async () => {
    process.env.ODDS_FOLLOWUP_MAX_PER_RUN = "2";
    candidates = ["a", "b", "c", "d"].map((u) => ({ user_id: u, last_search: "2026-12-01" }));
    const out = await OddsCheckFollowupHandler({});
    expect(out.sent).toBe(2);
    expect(brevo.sendTransactionalEmail).toHaveBeenCalledTimes(2);
  });

  test("falls back to the generic ask when no clicked card has a known page", async () => {
    fetchCardsFromCDN.mockRejectedValue(new Error("cdn down"));
    await OddsCheckFollowupHandler({});
    const mail = brevo.sendTransactionalEmail.mock.calls[0][0];
    expect(mail.subject).toBe("Did you apply for a card? Tell us how it went");
    expect(mail.htmlContent).not.toContain("submit%3Dtrue");
  });

  test("dry run reports masked recipients and writes or sends nothing, even while disabled", async () => {
    process.env.ODDS_FOLLOWUP_ENABLED = "false";
    const out = await OddsCheckFollowupHandler({ dryRun: true });
    expect(out.wouldSend).toEqual([{ email: "m***@example.com", last_search: "2026-12-01", cards: ["Card A"] }]);
    expect(brevo.sendTransactionalEmail).not.toHaveBeenCalled();
    expect(inserts()).toHaveLength(0);
    expect(calls(/UPDATE/)).toHaveLength(0);
  });

  test("test send goes only to the given address and touches no data", async () => {
    const out = await OddsCheckFollowupHandler({ testTo: "me@example.com", variant: "many" });
    expect(out.ok).toBe(true);
    expect(brevo.sendTransactionalEmail).toHaveBeenCalledTimes(1);
    expect(brevo.sendTransactionalEmail.mock.calls[0][0].to).toBe("me@example.com");
    expect(mysql.query).not.toHaveBeenCalled();
  });

  test("candidate query excludes handled users, opt-outs, and later contributors", async () => {
    await OddsCheckFollowupHandler({ dryRun: true });
    const [sql, params] = calls(/FROM approval_searches/)[0];
    expect(sql).toMatch(/f\.kind = \? OR f\.opted_out_at IS NOT NULL/);
    expect(sql).toMatch(/r\.submit_datetime >= s\.created_at/);
    expect(params).toEqual(["odds_check", 21, 180, "1970-01-02"]);
  });

  test("a floor date is passed through to the candidate query", async () => {
    process.env.ODDS_FOLLOWUP_NOT_BEFORE = "2026-12-29";
    await OddsCheckFollowupHandler({ dryRun: true });
    expect(calls(/FROM approval_searches/)[0][1][3]).toBe("2026-12-29");
    delete process.env.ODDS_FOLLOWUP_NOT_BEFORE;
  });

  test("clicked-card query drops cards already answered on site, keeps pending", async () => {
    await OddsCheckFollowupHandler({ dryRun: true });
    const [sql] = calls(/FROM card_apply_clicks/)[0];
    expect(sql).toMatch(/FROM apply_outcomes o/);
    expect(sql).toMatch(/o\.outcome <> 'pending'/);
  });

  test("the email names the month of the check, not 'a few weeks ago'", async () => {
    await OddsCheckFollowupHandler({});
    const mail = brevo.sendTransactionalEmail.mock.calls[0][0];
    expect(mail.textContent).toContain("You checked your approval odds on CreditOdds in December.");
  });
});

describe("email copy", () => {
  const variants = [
    buildEmail({ cards: [], token: "a".repeat(48) }),
    buildEmail({ cards: [{ card_name: "A & B <Card>", slug: "a-b" }], token: "a".repeat(48) }),
    buildEmail({ cards: [{ card_name: "A", slug: "a" }, { card_name: "B", slug: "b" }], token: "a".repeat(48) }),
  ];

  test.each(variants)("has a stop link, a reason, an address, and no em dashes", (mail) => {
    for (const body of [mail.htmlContent, mail.textContent]) {
      expect(body).toContain("email-preferences?t=");
      expect(body).toMatch(/checked your approval odds/);
      expect(body).toContain("400 E 75th St");
      expect(body).not.toMatch(/\u2014|&#8212;|&mdash;/);
    }
  });

  test("does not double the article on names that start with The", () => {
    const mail = buildEmail({ cards: [{ card_name: "The Platinum Card", slug: "the-platinum-card" }], token: "a".repeat(48) });
    expect(mail.subject).toBe("Did you apply for The Platinum Card?");
    expect(mail.textContent).toContain("a while back");
  });

  test("escapes card names in HTML", () => {
    expect(variants[1].htmlContent).toContain("A &amp; B &lt;Card&gt;");
    expect(variants[1].htmlContent).not.toContain("<Card>");
  });
});

describe("FollowupOptout", () => {
  const post = (body) => FollowupOptoutHandler({ httpMethod: "POST", body: JSON.stringify(body) });

  test("records the opt-out for a well-formed token", async () => {
    const res = await post({ token: "ab".repeat(24) });
    expect(res.statusCode).toBe(200);
    const [sql, params] = mysql.query.mock.calls[0];
    expect(sql).toMatch(/SET opted_out_at = COALESCE\(opted_out_at, NOW\(\)\) WHERE token = \?/);
    expect(params).toEqual(["ab".repeat(24)]);
  });

  test.each([[{}], [{ token: "short" }], [{ token: "Z".repeat(48) }]])("rejects malformed token %j without a query", async (body) => {
    const res = await post(body);
    expect(res.statusCode).toBe(400);
    expect(mysql.query).not.toHaveBeenCalled();
  });

  test("GET cannot opt anyone out", async () => {
    const res = await FollowupOptoutHandler({ httpMethod: "GET", queryStringParameters: { token: "ab".repeat(24) } });
    expect(res.statusCode).toBe(405);
    expect(mysql.query).not.toHaveBeenCalled();
  });
});
