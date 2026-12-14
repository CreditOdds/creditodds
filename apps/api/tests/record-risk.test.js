// Unit tests for the silent record-risk scoring (src/lib/record-risk.js).
// The fixtures mirror the December 2026 batch that prompted this: one new
// account, three issuers, identical $12k income / $1k limit / 0y history,
// and scores of 706, 300 and 500.

const { assessRecord, flagsForRecord, summarizeSubmitter } = require("../src/lib/record-risk");

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-03T18:00:00Z").getTime();

function rec(overrides = {}) {
  return {
    record_id: 1,
    card_id: 10,
    card_name: "Some Card",
    bank: "Some Bank",
    credit_score: 720,
    result: 1,
    listed_income: 85000,
    starting_credit_limit: 8000,
    length_credit: 6,
    date_applied: "2026-11-01",
    submit_datetime: new Date(NOW),
    admin_review: 1,
    ...overrides,
  };
}

const codes = (result) => result.flags.map((f) => f.code).sort();

const fakeBlueCash = rec({
  record_id: 4230, card_id: 1, card_name: "Blue Cash Everyday", bank: "American Express",
  credit_score: 706, listed_income: 12000, starting_credit_limit: 1000, length_credit: 0,
  date_applied: "2026-12-01", submit_datetime: new Date(NOW - 30 * 60 * 60 * 1000),
});
const fakeSavor = rec({
  record_id: 4231, card_id: 2, card_name: "Capital One SavorOne Cash Rewards", bank: "Capital One",
  credit_score: 300, listed_income: 12000, starting_credit_limit: 1000, length_credit: 0,
  date_applied: "2026-07-01", submit_datetime: new Date(NOW - 29 * 60 * 60 * 1000),
});
const fakeDiscover = rec({
  record_id: 4232, card_id: 3, card_name: "Discover it Cash Back", bank: "Discover",
  credit_score: 500, listed_income: 12000, starting_credit_limit: 1000, length_credit: 0,
  date_applied: "2026-09-01", submit_datetime: new Date(NOW),
});
const discoverStats = { approved_median_credit_score: 710, approved_count: 80 };

describe("assessRecord: the fake batch", () => {
  test("first record on its own only reads as a new submitter, so it publishes", () => {
    const result = assessRecord(fakeBlueCash, [], { firstSeenAt: null });
    expect(codes(result)).toEqual(["new_submitter"]);
    expect(result.hold).toBe(false);
  });

  test("a 300 score is held", () => {
    const result = assessRecord(fakeSavor, [fakeBlueCash], {
      firstSeenAt: fakeBlueCash.submit_datetime,
    });
    expect(codes(result)).toContain("score_floor");
    expect(result.hold).toBe(true);
  });

  test("third record trips sticky hold, low score, swing and cloned profile", () => {
    const heldSavor = { ...fakeSavor, admin_review: 0 };
    const result = assessRecord(fakeDiscover, [fakeBlueCash, heldSavor], {
      firstSeenAt: fakeBlueCash.submit_datetime,
      recentHeldCount: 1,
      cardStats: discoverStats,
    });
    expect(codes(result)).toEqual(
      ["cloned_profile", "low_score_approval", "prior_hold", "score_swing"].sort()
    );
    expect(result.hold).toBe(true);
  });

  test("third record is held even if the admin already released the second", () => {
    const result = assessRecord(fakeDiscover, [fakeBlueCash, fakeSavor], {
      firstSeenAt: fakeBlueCash.submit_datetime,
      recentHeldCount: 0,
      cardStats: discoverStats,
    });
    expect(result.hold).toBe(true);
  });
});

describe("assessRecord: honest submitters stay published", () => {
  test("new account backfilling four real applications in ten minutes", () => {
    const history = [
      rec({ record_id: 1, bank: "Chase", credit_score: 735, starting_credit_limit: 9000, submit_datetime: new Date(NOW - 9 * 60 * 1000), date_applied: "2026-03-01" }),
      rec({ record_id: 2, bank: "Citi", credit_score: 728, starting_credit_limit: 6500, submit_datetime: new Date(NOW - 6 * 60 * 1000), date_applied: "2026-06-01" }),
      rec({ record_id: 3, bank: "American Express", credit_score: 741, starting_credit_limit: 12000, submit_datetime: new Date(NOW - 3 * 60 * 1000), date_applied: "2026-08-01" }),
    ];
    const candidate = rec({ record_id: 4, bank: "Capital One", credit_score: 744, starting_credit_limit: 10000, date_applied: "2026-10-01" });
    const result = assessRecord(candidate, history, { firstSeenAt: history[0].submit_datetime });
    expect(codes(result)).toEqual(["burst", "new_submitter"]);
    expect(result.hold).toBe(false);
  });

  test("secured card approval at a low score with no stats", () => {
    const candidate = rec({ card_name: "Discover it Secured", credit_score: 480 });
    const result = assessRecord(candidate, [], { firstSeenAt: new Date(NOW - 400 * DAY) });
    expect(result.flags).toEqual([]);
  });

  test("subprime approval within 150 points of the card's own median", () => {
    const candidate = rec({ credit_score: 520 });
    const result = assessRecord(candidate, [], {
      firstSeenAt: new Date(NOW - 400 * DAY),
      cardStats: { approved_median_credit_score: 610, approved_count: 40 },
    });
    expect(result.flags).toEqual([]);
  });

  test("a denial at a low score is not an implausible approval", () => {
    const candidate = rec({ credit_score: 420, result: 0, starting_credit_limit: null });
    const result = assessRecord(candidate, [], {
      firstSeenAt: new Date(NOW - 400 * DAY),
      cardStats: discoverStats,
    });
    expect(result.flags).toEqual([]);
  });

  test("a big score change across years is not a swing", () => {
    const old = rec({ record_id: 1, credit_score: 560, date_applied: "2023-01-01" });
    const candidate = rec({ record_id: 2, credit_score: 780, date_applied: "2026-11-01" });
    const result = assessRecord(candidate, [old], { firstSeenAt: new Date(NOW - 1000 * DAY) });
    expect(result.flags).toEqual([]);
  });

  test("same income and history but different limits is not cloned", () => {
    const history = [
      rec({ record_id: 1, bank: "Chase", starting_credit_limit: 5000 }),
      rec({ record_id: 2, bank: "Citi", starting_credit_limit: 7000 }),
    ];
    const candidate = rec({ record_id: 3, bank: "Discover", starting_credit_limit: 3000 });
    const result = assessRecord(candidate, history, { firstSeenAt: new Date(NOW - 400 * DAY) });
    expect(codes(result)).not.toContain("cloned_profile");
  });
});

describe("read-time helpers for the admin console", () => {
  const ctx = {
    firstSeenAt: fakeBlueCash.submit_datetime,
    records: [fakeBlueCash, { ...fakeSavor, admin_review: 0 }, { ...fakeDiscover, admin_review: 0 }],
  };

  test("flagsForRecord judges new_submitter as of the record's own submission", () => {
    expect(codes(flagsForRecord(fakeBlueCash, ctx, null))).toContain("new_submitter");
  });

  test("summarizeSubmitter collects flags and counts held rows", () => {
    const summary = summarizeSubmitter(ctx, new Map([[3, discoverStats]]));
    expect(summary.record_count).toBe(3);
    expect(summary.held_count).toBe(2);
    expect(summary.rejected_count).toBe(0);
    expect(summary.flags.map((f) => f.code)).toEqual(
      expect.arrayContaining(["score_floor", "low_score_approval", "score_swing", "cloned_profile", "new_submitter"])
    );
  });
});
