// Shared admin check for API handlers.
//
// The Firebase authorizer flattens the `admin` custom claim into the request
// context as the string 'true'/'false'. The fallback list covers the master
// admin account in case its custom claim is ever missing. Keep in sync with
// ADMIN_USER_IDS in apps/web-next/src/lib/admin.ts.
const FALLBACK_ADMIN_IDS = ['zXOyHmGl7HStyAqEdLsgXLA5inS2'];

function isAdmin(event) {
  const userId = event?.requestContext?.authorizer?.sub;
  const adminClaim = event?.requestContext?.authorizer?.admin;
  if (adminClaim === 'true') return true;
  return Boolean(userId) && FALLBACK_ADMIN_IDS.includes(userId);
}

module.exports = { isAdmin, FALLBACK_ADMIN_IDS };
