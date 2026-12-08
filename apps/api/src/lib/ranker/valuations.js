// Point/mile valuations — keep in sync with data/valuations.yaml.
//
// This is the single source of truth used by both the Lambda backend
// (wallet-picks handlers) and the Next.js frontend (via tsconfig path
// alias). Plain CommonJS so SAM bundles it without a build step.

const valuations = [
  { program: "Chase Ultimate Rewards", slug: "chase-ultimate-rewards", cpp: 1.25, match: ["chase sapphire", "freedom", "ink business preferred"], toolSlug: "chase-ultimate-rewards" },
  // exclude guards against co-brand cards whose name contains "American
  // Express" but which earn the partner's currency, not MR (e.g. "Marriott
  // Bonvoy Bevy American Express" earns Bonvoy points at ~0.7cpp, and
  // "Navy Federal More Rewards American Express" earns NavFed points).
  // Fetch Points: Doctor of Credit priced a $50 Amazon gift card at 55,000
  // points (~0.09cpp). Points have no cash value per Fetch's terms. Listed
  // before Amex so "Fetch Go American Express" doesn't fall through to MR.
  { program: "Fetch Points", slug: "fetch-points", cpp: 0.09, match: ["fetch"] },
  { program: "Amex Membership Rewards", slug: "amex-membership-rewards", cpp: 1.2, match: ["american express", "amex", "gold card", "platinum card"], exclude: ["delta", "hilton", "skymiles", "marriott", "bonvoy", "navy federal", "wells fargo", "fetch"], toolSlug: "amex-membership-rewards" },
  { program: "Delta SkyMiles", slug: "delta-skymiles", cpp: 1.20, match: ["delta", "skymiles"], toolSlug: "delta-skymiles" },
  { program: "United MileagePlus", slug: "united-mileageplus", cpp: 1.21, match: ["united"], toolSlug: "united-miles" },
  { program: "Hilton Honors", slug: "hilton-honors", cpp: 0.5, match: ["hilton"], toolSlug: "hilton-honors-points" },
  { program: "World of Hyatt", slug: "world-of-hyatt", cpp: 2.0, match: ["hyatt"], toolSlug: "world-of-hyatt-points" },
  { program: "IHG One Rewards", slug: "ihg-one-rewards", cpp: 0.5, match: ["ihg"], toolSlug: "ihg-one-rewards-points" },
  // "ritz" covers the Chase Ritz-Carlton card, which earns Bonvoy points
  // but has neither "marriott" nor "bonvoy" in its name.
  { program: "Marriott Bonvoy", slug: "marriott-bonvoy", cpp: 0.7, match: ["marriott", "bonvoy", "ritz"], toolSlug: "marriott-bonvoy-points" },
  { program: "Capital One Miles", slug: "capital-one-miles", cpp: 1.0, match: ["capital one"], toolSlug: "capital-one-miles" },
  { program: "Bilt Rewards", slug: "bilt-rewards", cpp: 1.0, match: ["bilt"], toolSlug: "bilt-rewards-points" },
  { program: "Citi ThankYou", slug: "citi-thankyou", cpp: 1.0, match: ["citi"], toolSlug: "citi-thankyou-points" },
  { program: "Choice Privileges", slug: "choice-privileges", cpp: 0.7, match: ["choice"], toolSlug: "choice-privileges-points" },
  { program: "Wells Fargo Rewards", slug: "wells-fargo-rewards", cpp: 1.0, match: ["wells fargo"] },
  { program: "Southwest Rapid Rewards", slug: "southwest-rapid-rewards", cpp: 1.30, match: ["southwest"], toolSlug: "southwest-rapid-rewards" },  // Ford values 15,000 points at "up to $75" (0.5cpp), redeemable only
  // through Ford Rewards for service, parts and accessories.
  { program: "Ford Rewards", slug: "ford-rewards", cpp: 0.5, match: ["ford rewards"] },
];

const DEFAULT_CPP = 1.0;

function getValuationDetails(cardName) {
  const name = cardName.toLowerCase();
  for (const v of valuations) {
    if (v.exclude && v.exclude.some((ex) => name.includes(ex))) continue;
    if (v.match.some((m) => name.includes(m))) return v;
  }
  return undefined;
}

function getValuation(cardName) {
  return getValuationDetails(cardName)?.cpp ?? DEFAULT_CPP;
}

function getValuationBySlug(slug) {
  return valuations.find((v) => v.slug === slug);
}

function getAllValuations() {
  return valuations;
}

module.exports = {
  getValuation,
  getValuationDetails,
  getValuationBySlug,
  getAllValuations,
};
