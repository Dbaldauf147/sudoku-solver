// Catches the address that is perfectly valid and still wrong: someone@gmai.com.
//
// A typo in the domain passes every format check, the mail server accepts it, and nothing bounces
// back to the app — so the digest reads as "on" while somebody else's server collects it. This
// only ever *suggests*: a real domain can sit one letter from a famous one, so the caller has to
// offer a way to keep the address as typed.

// The providers worth guessing at. Short names (me.com, aol.com) are left out as targets because
// too many real domains are a letter away from them.
const TARGETS = ["gmail.com", "googlemail.com", "yahoo.com", "hotmail.com", "outlook.com", "icloud.com", "protonmail.com", "comcast.net"];
// Real providers that happen to be one edit from a target.
const REAL = new Set([...TARGETS, "mail.com", "ymail.com", "email.com", "gmx.com"]);

// True when one insertion, deletion, substitution or swap of neighbours turns `a` into `b`.
function oneEditApart(a, b) {
  if (a === b) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return a.slice(i + 1) === b.slice(i + 1)            // substituted
    || a.slice(i + 1) === b.slice(i)                  // one extra letter
    || a.slice(i) === b.slice(i + 1)                  // one missing letter
    || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));   // swapped
}

/** The address this was probably meant to be, or null when it looks fine as typed. */
export function suggestEmail(address) {
  const v = String(address || "").trim(), at = v.lastIndexOf("@");
  if (at < 1) return null;
  const domain = v.slice(at + 1).toLowerCase();
  if (REAL.has(domain)) return null;
  const hit = TARGETS.find((t) => oneEditApart(domain, t));
  return hit ? `${v.slice(0, at)}@${hit}` : null;
}
